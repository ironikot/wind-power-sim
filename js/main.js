// =====================================================================
// main.js — 状態管理・UI結線・シミュレーションループ
// =====================================================================

// ---------------- 状態 ----------------
const App = {
  state: { mode: 'offshore', turbines: [], hills: [], terrainGrid: null },
  savedStates: {},           // モード切替時にレイアウトを保持
  env: null,
  farmResult: null,
  dirSweepData: null,
  selected: null,            // {kind:'turbine'|'hill', index}
  playing: false,
  _recomputePending: null
};

function currentModel() {
  return App.state.mode === 'offshore' ? TURBINE_MODELS.iea15 : TURBINE_MODELS.iea34;
}

// ---------------- プリセット ----------------
function presetOffshore() {
  const D = TURBINE_MODELS.iea15.rotorDiameter;
  const turbines = [];
  // 3行(風下方向=東西) × 4列(南北) / 行間8D・列間6D
  const xs = [-8 * D, 0, 8 * D];
  const zs = [-9 * D, -3 * D, 3 * D, 9 * D];
  for (const x of xs) for (const z of zs) {
    turbines.push({ x, z, model: TURBINE_MODELS.iea15 });
  }
  return { mode: 'offshore', turbines, hills: [], terrainGrid: null };
}

function presetOnshore() {
  const m = TURBINE_MODELS.iea34;
  // 北西→南東に走る尾根 (山3つ) + 平地・風下の対照用風車
  const hills = [
    { x: -400, z: -350, height: 320, sigma: 500 },
    { x: 350,  z: 150,  height: 380, sigma: 550 },
    { x: 1150, z: 650,  height: 280, sigma: 450 }
  ];
  const turbines = [
    { x: -400,  z: -350, model: m },  // T1 山頂A
    { x: 350,   z: 150,  model: m },  // T2 山頂B (最高峰)
    { x: 1150,  z: 650,  model: m },  // T3 山頂C
    { x: -30,   z: -100, model: m },  // T4 鞍部
    { x: -2000, z: -900, model: m },  // T5 平地 (風上・対照用)
    { x: 1250,  z: 150,  model: m }   // T6 山Bの風下 (遮蔽の実験用)
  ];
  return { mode: 'onshore', turbines, hills, terrainGrid: null };
}

// ---------------- env 構築 ----------------
function buildEnv() {
  const s = App.state;
  return {
    mode: s.mode,
    uHubRef: parseFloat($('windSpeedRange').value),
    dirDeg: parseFloat($('windDirRange').value),
    z0: parseFloat($('z0Sel').value),
    wakeK: parseFloat($('wakeKRange').value),
    tempC: parseFloat($('tempInput').value) || 15,
    hills: s.hills,
    terrain: stateTerrain(s),
    refHub: currentModel().hubHeight
  };
}

function $(id) { return document.getElementById(id); }

// ---------------- 再計算 ----------------
// opts: {sweep: 風向スイープ再計算, terrain: 地形再構築, farm: 風車再構築, aep}
function scheduleRecompute(opts = {}) {
  App._recomputePending = Object.assign(App._recomputePending || {}, opts, { core: true });
  // rAFは非表示タブで止まるためsetTimeoutでまとめて実行
  if (App._recomputeTimer) return;
  App._recomputeTimer = setTimeout(() => {
    App._recomputeTimer = null;
    const p = App._recomputePending;
    if (!p) return;
    App._recomputePending = null;
    doRecompute(p);
  }, 0);
}

function doRecompute(p) {
  const s = App.state;
  App.env = buildEnv();

  if (p.terrain) Scene3D.rebuildTerrain(s);
  if (p.farm) Scene3D.rebuildTurbines(s);

  App.farmResult = computeFarm(s.turbines, App.env);
  Scene3D.updateSimVisuals(App.farmResult, App.env, s);

  ChartsUI.updateBar(App.farmResult);
  ChartsUI.updateCurve(App.farmResult, currentModel(), airDensity(0, App.env.tempC));
  if (p.sweep || !App.dirSweepData) {
    App.dirSweepData = ChartsUI.updateDirSweep(s.turbines, App.env);
  } else {
    ChartsUI.updateDirMarker(App.env.dirDeg);
  }

  updateKpi();
  updateCompass();
  updateSelectionPanel();
  refreshTurbineList();
  if (p.aep !== false) scheduleAep();
}

// ---------------- 風車リスト (ファーム構成タブ) ----------------
function refreshTurbineList() {
  const sel = $('turbineListSel');
  const prev = sel.value;
  sel.innerHTML = '';
  App.state.turbines.forEach((t, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    const ts = App.farmResult && App.farmResult.turbines.find(x => x.idx === i);
    opt.textContent = `T${i + 1} — ${(t.model.ratedKw / 1000).toFixed(1)}MW` +
      (ts ? ` (現在 ${(ts.powerKw / 1000).toFixed(2)}MW)` : '');
    sel.appendChild(opt);
  });
  // 3D側の選択と同期、なければ前回値を維持
  if (App.selected && App.selected.kind === 'turbine') sel.value = App.selected.index;
  else if (prev !== '' && prev < App.state.turbines.length) sel.value = prev;
  const t = App.state.turbines[parseInt(sel.value)];
  if (t) $('turbineModelSel').value = t.model.key;
}

// ---------------- 実地形読込 (国土地理院DEM) ----------------
async function loadGeoTerrain() {
  const m = $('geoLatLon').value.match(/(-?\d{1,2}(?:\.\d+)?)[,\s]+(-?\d{1,3}(?:\.\d+)?)/);
  if (!m) {
    $('geoStatus').textContent = '座標を「緯度, 経度」形式で入力してください (例: 34.706, 136.331)';
    return;
  }
  const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
  if (Math.abs(lat) > 85 || Math.abs(lon) > 180) {
    $('geoStatus').textContent = '座標が範囲外です';
    return;
  }
  const sizeM = parseInt($('geoSize').value);
  if (App.state.mode !== 'onshore') {
    $('siteModeSel').value = 'onshore';
    switchMode('onshore');
  }
  $('geoLoadBtn').disabled = true;
  $('geoStatus').textContent = '標高タイル取得中...';
  try {
    const terrain = await GeoData.loadRealTerrain(lat, lon, sizeM,
      msg => { $('geoStatus').textContent = msg; });
    App.state.terrainGrid = terrain;
    App.selected = null;
    // 風車を新しいドメイン内へ収める
    const lim = sizeM / 2 * 0.95;
    for (const t of App.state.turbines) {
      t.x = Math.max(-lim, Math.min(lim, t.x));
      t.z = Math.max(-lim, Math.min(lim, t.z));
    }
    $('geoStatus').textContent =
      `読込完了 (${terrain.meta.src}${terrain.meta.fromCache ? '・キャッシュ利用' : ''}): ` +
      `標高 ${Math.round(terrain.baseElev)}〜` +
      `${Math.round(terrain.baseElev + terrain.maxH)}m / 範囲 ${sizeM / 1000}km四方`;
    scheduleRecompute({ terrain: true, farm: true, sweep: true });
  } catch (e) {
    $('geoStatus').textContent = 'エラー: ' + e.message;
  } finally {
    $('geoLoadBtn').disabled = false;
  }
}

function applyModelToTurbine(index, modelKey) {
  const t = App.state.turbines[index];
  if (!t || !TURBINE_MODELS[modelKey] || t.model.key === modelKey) return;
  t.model = TURBINE_MODELS[modelKey];
  scheduleRecompute({ farm: true, sweep: true });
}

function updateKpi() {
  const r = App.farmResult;
  const n = r.turbines.length || 1;
  const rated = r.turbines.reduce((a, s) => a + s.model.ratedKw, 0);
  const wakeLoss = r.totalNoWakeKw > 0 ? (1 - r.totalKw / r.totalNoWakeKw) * 100 : 0;
  const terr = r.totalFlatKw > 0 ? (r.totalNoWakeKw / r.totalFlatKw - 1) * 100 : 0;
  $('kpiTotal').textContent = (r.totalKw / 1000).toFixed(2);
  $('kpiAvg').textContent = (r.totalKw / n / 1000).toFixed(2);
  $('kpiWakeLoss').textContent = wakeLoss.toFixed(1);
  $('kpiTerrain').textContent = (terr >= 0 ? '+' : '') + terr.toFixed(1);
  $('kpiCf').textContent = rated > 0 ? (r.totalKw / rated * 100).toFixed(1) : '-';
  $('nowTotal').textContent = (r.totalKw / 1000).toFixed(2);
  $('nowWind').textContent = App.env.uHubRef.toFixed(1) + ' m/s / ' + dirName(App.env.dirDeg);
  $('nowCount').textContent = n;
}

const DIR_NAMES = ['北','北北東','北東','東北東','東','東南東','南東','南南東','南','南南西','南西','西南西','西','西北西','北西','北北西'];
function dirName(deg) {
  return DIR_NAMES[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16] + ` (${Math.round(deg)}°)`;
}

function updateCompass() {
  // 矢印は「風が向かう」方向を指す (dirDeg = 吹いて来る方角)
  // ➤グリフは右向き(東)なので、方位角→CSS回転は-90°補正
  $('compassArrow').style.transform = `rotate(${(App.env.dirDeg + 180 - 90 + 360) % 360}deg)`;
  $('windDirVal').textContent = dirName(App.env.dirDeg);
  $('windSpeedVal').textContent = App.env.uHubRef.toFixed(1) + ' m/s';
}

// ---------------- AEP (デバウンス) ----------------
let aepTimer = null;
function scheduleAep() {
  clearTimeout(aepTimer);
  aepTimer = setTimeout(computeAepUI, 400);
}

function computeAepUI() {
  const s = App.state;
  if (!s.turbines.length) { $('aepResult').innerHTML = '風車がありません'; return; }
  const k = parseFloat($('weibullKRange').value);
  const meanV = parseFloat($('meanWindRange').value);
  const res = computeAEP(s.turbines, App.env, k, meanV);
  const rated = s.turbines.reduce((a, t) => a + t.model.ratedKw, 0);
  const cf = res.farmMwh / (rated * 8760 / 1000) * 100;
  $('aepResult').innerHTML =
    `<table class="kpi">
      <tr><td>年間発電量 (AEP)</td><td><b>${Math.round(res.farmMwh).toLocaleString()}</b> MWh/年</td></tr>
      <tr><td>設備利用率</td><td><b>${cf.toFixed(1)}</b> %</td></tr>
      <tr><td>ワイブル尺度 C</td><td>${res.C.toFixed(2)} m/s</td></tr>
      <tr><td>定格合計</td><td>${(rated / 1000).toFixed(1)} MW</td></tr>
    </table>
    <div class="hint">※現在の風向のままワイブル分布で風速のみ積分した簡易値。実際のAEPは風配図(方位別出現率)の積分が必要です。</div>`;
}

// ---------------- 選択パネル ----------------
function updateSelectionPanel() {
  const panel = $('objPanel');
  const sel = App.selected;
  if (!sel) { panel.style.display = 'none'; return; }
  panel.style.display = 'block';
  const isT = sel.kind === 'turbine';
  $('objTitle').textContent = isT ? `風車 T${sel.index + 1}` : `山 #${sel.index + 1}`;
  $('hillParams').style.display = isT ? 'none' : 'block';
  $('turbineParams').style.display = isT ? 'block' : 'none';

  if (isT) {
    const t = App.state.turbines[sel.index];
    if (!t) { App.selected = null; panel.style.display = 'none'; return; }
    $('objX').value = t.x.toFixed(1);
    $('objZ').value = t.z.toFixed(1);
    $('objModelSel').value = t.model.key;
    const ts = App.farmResult && App.farmResult.turbines.find(x => x.idx === sel.index);
    $('pickInfo').textContent = ts ?
      `T${sel.index + 1} ${ts.model.name}
位置: X=${t.x.toFixed(0)}m Z=${t.z.toFixed(0)}m 標高=${ts.elev.toFixed(0)}m
周囲風速(地形込): ${ts.uAmb.toFixed(2)} m/s (地形係数 ×${ts.terrainFac.toFixed(3)})
実効風速(ウェイク後): ${ts.uEff.toFixed(2)} m/s (欠損 ${(ts.deficit * 100).toFixed(1)}%)
乱流強度TI: ${(ts.ti * 100).toFixed(1)}%  空気密度: ${ts.rho.toFixed(3)} kg/m³
出力: ${ts.powerKw.toFixed(0)} kW / 定格 ${ts.model.ratedKw} kW
回転数: ${ts.rpm.toFixed(1)} rpm` : '';
  } else {
    const h = App.state.hills[sel.index];
    if (!h) { App.selected = null; panel.style.display = 'none'; return; }
    $('objX').value = h.x.toFixed(0);
    $('objZ').value = h.z.toFixed(0);
    $('hillHeightRange').value = h.height;
    $('hillHeightVal').textContent = h.height + ' m';
    $('hillSigmaRange').value = h.sigma;
    $('hillSigmaVal').textContent = h.sigma + ' m';
    const slope = 0.6065 * h.height / h.sigma;
    $('pickInfo').textContent =
      `山 #${sel.index + 1}
位置: X=${h.x.toFixed(0)}m Z=${h.z.toFixed(0)}m
高さ: ${h.height}m  広がりσ: ${h.sigma}m
最大斜度: ${slope.toFixed(2)} ${slope > 0.3 ? '(剥離あり: 風下に強い遮蔽・乱流)' : '(付着流)'}
山頂増速率(Taylor&Lee): +${(1.6 * (slope > 0.3 ? 0.3 * h.sigma / 0.6065 : h.height) / (1.1774 * h.sigma) * 100).toFixed(0)}% (地表付近)`;
  }
}

// ---------------- 3Dコールバック ----------------
const sceneCallbacks = {
  onGroundClick(mode, x, z) {
    if (mode === 'addTurbine') {
      App.state.turbines.push({ x, z, model: currentModel() });
      App.selected = { kind: 'turbine', index: App.state.turbines.length - 1 };
      scheduleRecompute({ farm: true, sweep: true });
    } else if (mode === 'addHill' && App.state.mode === 'onshore') {
      if (App.state.terrainGrid) {
        $('geoStatus').textContent = '実地形モードでは山を追加できません。「手動地形に戻す」を押してください。';
        return;
      }
      App.state.hills.push({ x, z, height: 250, sigma: 450 });
      App.selected = { kind: 'hill', index: App.state.hills.length - 1 };
      scheduleRecompute({ terrain: true, farm: true, sweep: true });
    }
  },
  onSelect(kind, index) {
    App.selected = kind ? { kind, index } : null;
    updateSelectionPanel();
    refreshTurbineList();
  },
  onDrag(kind, index, x, z) {
    if (kind === 'turbine' && App.state.turbines[index]) {
      App.state.turbines[index].x = x;
      App.state.turbines[index].z = z;
      scheduleRecompute({ farm: true });
    } else if (kind === 'hill' && App.state.hills[index]) {
      App.state.hills[index].x = x;
      App.state.hills[index].z = z;
      scheduleRecompute({ terrain: true, farm: true });
    }
  },
  onDragEnd() { scheduleRecompute({ sweep: true }); }
};

// ---------------- モード切替 ----------------
function switchMode(mode) {
  App.savedStates[App.state.mode] = App.state;
  App.state = App.savedStates[mode] || (mode === 'offshore' ? presetOffshore() : presetOnshore());
  App.selected = null;
  // 既定パラメータ (文献推奨値): ウェイクk 洋上0.04/陸上0.075, z0 海面0.0002/森林0.4
  $('wakeKRange').value = mode === 'offshore' ? 0.04 : 0.075;
  $('wakeKVal').textContent = $('wakeKRange').value;
  $('z0Sel').value = mode === 'offshore' ? '0.0002' : '0.4';
  $('windSpeedRange').value = mode === 'offshore' ? 10 : 8;
  $('meanWindRange').value = mode === 'offshore' ? 8.5 : 7.0;
  $('meanWindVal').textContent = $('meanWindRange').value + ' m/s';
  $('weibullKRange').value = mode === 'offshore' ? 2.2 : 1.8;
  $('weibullKVal').textContent = $('weibullKRange').value;
  $('modeAddHillBtn').style.display = mode === 'onshore' ? '' : 'none';
  $('realTerrainFs').style.display = mode === 'onshore' ? '' : 'none';
  $('obsHeightInput').value = currentModel().hubHeight;
  $('modelInfo').textContent = modelInfoText();
  $('modeBadge').textContent = mode === 'offshore' ? '洋上ウィンドファーム' : '陸上(山岳)ウィンドファーム';
  scheduleRecompute({ terrain: true, farm: true, sweep: true });
}

function modelInfoText() {
  const m = currentModel();
  return `${m.name}
定格 ${(m.ratedKw / 1000).toFixed(1)} MW / ロータ径 ${m.rotorDiameter} m / ハブ高 ${m.hubHeight} m
カットイン ${m.cutIn} m/s / 定格風速 ${m.ratedV} m/s / カットアウト ${m.cutOut} m/s
出典: IEA Wind Task 37 参照風車 (NRELデータ)`;
}

// ---------------- グリッド再配置 (洋上) ----------------
function relayoutGrid() {
  const m = currentModel();
  const D = m.rotorDiameter;
  const rows = parseInt($('gridRowsInput').value) || 3;   // 東西 (風下方向)
  const cols = parseInt($('gridColsInput').value) || 4;   // 南北
  const dxD = parseFloat($('gridDxInput').value) || 8;
  const dzD = parseFloat($('gridDzInput').value) || 6;
  const turbines = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      turbines.push({
        x: (r - (rows - 1) / 2) * dxD * D,
        z: (c - (cols - 1) / 2) * dzD * D,
        model: m
      });
    }
  }
  App.state.turbines = turbines;
  App.selected = null;
  scheduleRecompute({ farm: true, sweep: true });
}

// ---------------- 初期化 ----------------
function initUI() {
  // タブ
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
    });
  });

  // 3Dモードボタン
  const modeBtns = { modeOrbitBtn: 'orbit', modeAddTurbineBtn: 'addTurbine',
    modeAddHillBtn: 'addHill', modeSelectBtn: 'select' };
  for (const [id, mode] of Object.entries(modeBtns)) {
    $(id).addEventListener('click', () => {
      Object.keys(modeBtns).forEach(i => $(i).classList.remove('active'));
      $(id).classList.add('active');
      Scene3D.setInteractionMode(mode);
    });
  }
  $('modeOrbitBtn').classList.add('active');

  $('colorModeSel').addEventListener('change', e => Scene3D.setColorMode(e.target.value));
  $('showWakeChk').addEventListener('change', e => Scene3D.setShowWake(e.target.checked));
  $('showParticlesChk').addEventListener('change', e => Scene3D.setShowParticles(e.target.checked));
  $('showContoursChk').addEventListener('change', e => Scene3D.setShowContours(e.target.checked));

  // 風車リスト (ファーム構成タブ)
  $('turbineListSel').addEventListener('change', () => {
    const i = parseInt($('turbineListSel').value);
    if (isNaN(i) || !App.state.turbines[i]) return;
    App.selected = { kind: 'turbine', index: i };
    $('turbineModelSel').value = App.state.turbines[i].model.key;
    updateSelectionPanel();
  });
  $('turbineModelSel').addEventListener('change', () => {
    const i = parseInt($('turbineListSel').value);
    if (!isNaN(i)) applyModelToTurbine(i, $('turbineModelSel').value);
  });
  $('turbineDeleteBtn').addEventListener('click', () => {
    const i = parseInt($('turbineListSel').value);
    if (isNaN(i) || !App.state.turbines[i]) return;
    App.state.turbines.splice(i, 1);
    App.selected = null;
    scheduleRecompute({ farm: true, sweep: true });
  });
  $('objModelSel').addEventListener('change', () => {
    if (App.selected && App.selected.kind === 'turbine') {
      applyModelToTurbine(App.selected.index, $('objModelSel').value);
    }
  });

  // 実測比較タブ
  $('tplBtn').addEventListener('click', () => Actual.downloadTemplate());
  $('actualCsvFile').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { Actual.loadText(reader.result); }
      catch (err) { $('actualStatus').textContent = '読込エラー: ' + err.message; }
    };
    reader.readAsText(file);
    e.target.value = '';
  });
  $('cmpRefreshBtn').addEventListener('click', () => Actual.compare());
  $('obsHeightInput').addEventListener('change', () => Actual.compare());
  $('calibBtn').addEventListener('click', () => Actual.calibrate());

  // 実地形読込
  $('geoLoadBtn').addEventListener('click', loadGeoTerrain);
  $('geoClearBtn').addEventListener('click', () => {
    App.state.terrainGrid = null;
    if (!App.state.hills.length) App.state.hills = presetOnshore().hills;
    App.selected = null;
    $('geoStatus').textContent = '手動地形(ガウス山)に戻しました';
    scheduleRecompute({ terrain: true, farm: true, sweep: true });
  });

  // 風況スライダー
  $('windSpeedRange').addEventListener('input', () => scheduleRecompute({ sweep: true }));
  $('windDirRange').addEventListener('input', () => scheduleRecompute({}));
  $('tempInput').addEventListener('change', () => scheduleRecompute({ sweep: true }));
  $('wakeKRange').addEventListener('input', () => {
    $('wakeKVal').textContent = $('wakeKRange').value;
    scheduleRecompute({ sweep: true });
  });
  $('z0Sel').addEventListener('change', () => scheduleRecompute({ sweep: true }));

  // 風向再生
  $('playBtn').addEventListener('click', () => {
    App.playing = !App.playing;
    $('playBtn').textContent = App.playing ? '⏸ 停止' : '▶ 風向回転';
    if (App.playing) playLoop();
  });

  // モード切替
  $('siteModeSel').addEventListener('change', e => switchMode(e.target.value));

  // グリッド
  $('relayoutBtn').addEventListener('click', relayoutGrid);
  $('presetBtn').addEventListener('click', () => {
    App.state = App.state.mode === 'offshore' ? presetOffshore() : presetOnshore();
    App.selected = null;
    scheduleRecompute({ terrain: true, farm: true, sweep: true });
  });

  // ワイブル
  $('weibullKRange').addEventListener('input', () => {
    $('weibullKVal').textContent = $('weibullKRange').value;
    scheduleAep();
  });
  $('meanWindRange').addEventListener('input', () => {
    $('meanWindVal').textContent = $('meanWindRange').value + ' m/s';
    scheduleAep();
  });

  // 選択パネル
  $('objX').addEventListener('change', () => moveSelected());
  $('objZ').addEventListener('change', () => moveSelected());
  $('hillHeightRange').addEventListener('input', () => {
    if (App.selected && App.selected.kind === 'hill') {
      App.state.hills[App.selected.index].height = parseFloat($('hillHeightRange').value);
      $('hillHeightVal').textContent = $('hillHeightRange').value + ' m';
      scheduleRecompute({ terrain: true, sweep: true });
    }
  });
  $('hillSigmaRange').addEventListener('input', () => {
    if (App.selected && App.selected.kind === 'hill') {
      App.state.hills[App.selected.index].sigma = parseFloat($('hillSigmaRange').value);
      $('hillSigmaVal').textContent = $('hillSigmaRange').value + ' m';
      scheduleRecompute({ terrain: true, sweep: true });
    }
  });
  $('objDeleteBtn').addEventListener('click', () => {
    if (!App.selected) return;
    if (App.selected.kind === 'turbine') App.state.turbines.splice(App.selected.index, 1);
    else App.state.hills.splice(App.selected.index, 1);
    App.selected = null;
    scheduleRecompute({ terrain: true, farm: true, sweep: true });
  });

  // 出力・保存
  $('exportCsvBtn').addEventListener('click', () =>
    exportCsv(App.state, App.env, App.farmResult, App.dirSweepData));
  $('saveProjectBtn').addEventListener('click', () =>
    saveProject(App.state, App.env, {
      k: parseFloat($('weibullKRange').value),
      meanV: parseFloat($('meanWindRange').value)
    }));
  $('loadProjectFile').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { loadProjectData(JSON.parse(reader.result)); }
      catch (err) { alert('読込エラー: ' + err.message); }
    };
    reader.readAsText(file);
    e.target.value = '';
  });
}

function moveSelected() {
  if (!App.selected) return;
  const x = parseFloat($('objX').value), z = parseFloat($('objZ').value);
  if (isNaN(x) || isNaN(z)) return;
  if (App.selected.kind === 'turbine') {
    Object.assign(App.state.turbines[App.selected.index], { x, z });
    scheduleRecompute({ farm: true, sweep: true });
  } else {
    Object.assign(App.state.hills[App.selected.index], { x, z });
    scheduleRecompute({ terrain: true, farm: true, sweep: true });
  }
}

function loadProjectData(data) {
  if (data.app !== 'jc_wind_sim') throw new Error('jc_wind_simのプロジェクトファイルではありません');
  const mode = data.mode === 'onshore' ? 'onshore' : 'offshore';
  $('siteModeSel').value = mode;
  switchMode(mode);
  const m = currentModel();
  App.state = {
    mode,
    turbines: (data.turbines || []).map(t =>
      ({ x: t.x, z: t.z, model: TURBINE_MODELS[t.model] || m })),
    hills: (data.hills || []).map(h => ({ x: h.x, z: h.z, height: h.height, sigma: h.sigma }))
  };
  if (data.env) {
    $('windSpeedRange').value = data.env.uHubRef ?? 10;
    $('windDirRange').value = data.env.dirDeg ?? 270;
    $('z0Sel').value = String(data.env.z0 ?? (mode === 'offshore' ? 0.0002 : 0.4));
    $('wakeKRange').value = data.env.wakeK ?? (mode === 'offshore' ? 0.04 : 0.075);
    $('wakeKVal').textContent = $('wakeKRange').value;
  }
  if (data.weibull) {
    $('weibullKRange').value = data.weibull.k;
    $('weibullKVal').textContent = data.weibull.k;
    $('meanWindRange').value = data.weibull.meanV;
    $('meanWindVal').textContent = data.weibull.meanV + ' m/s';
  }
  App.selected = null;
  // 実地形メタがあれば再取得 (グリッドはファイルに含めず座標から復元)
  if (data.terrain && data.terrain.lat != null) {
    $('geoLatLon').value = `${data.terrain.lat}, ${data.terrain.lon}`;
    if ([...$('geoSize').options].some(o => +o.value === data.terrain.sizeM)) {
      $('geoSize').value = data.terrain.sizeM;
    }
    loadGeoTerrain();
  }
  scheduleRecompute({ terrain: true, farm: true, sweep: true });
}

function playLoop() {
  if (!App.playing) return;
  const el = $('windDirRange');
  el.value = (parseFloat(el.value) + 1.5) % 360;
  scheduleRecompute({});
  setTimeout(playLoop, 100);
}

// ---------------- 起動 ----------------
window.addEventListener('DOMContentLoaded', () => {
  ChartsUI.init();
  Scene3D.init($('viewport'), sceneCallbacks);
  initUI();
  App.state = presetOffshore();
  switchMode('offshore');
});
