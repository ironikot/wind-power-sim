// =====================================================================
// wind.js — 風況物理モデル
//
// 実装モデルと出典:
//  1. 鉛直風速プロファイル: 対数則 U(z) = U* /κ · ln(z/z0)
//     粗度長 z0: 海面 0.0002m / 草地 0.03m / 森林・山岳 0.4m (ESDU, WMO標準値)
//  2. 丘陵増速 (スピードアップ): Taylor & Lee (1984)
//     "Simple guidelines for estimating wind speed variations due to
//      small scale topographic features"
//     ΔS_max = B·H/L1 (3D軸対称丘 B≈1.6)、鉛直減衰 e^(-A·z/L1) (A≈4)
//     斜度 > 0.3 で剥離 → 増速頭打ち + 風下遮蔽 (WAsP等と同じ扱い)
//  3. 風車後流 (ウェイク): Jensen / Park モデル (Jensen 1983, Katić et al. 1986)
//     δ = (1-√(1-Ct)) · (r0/(r0+k·x))² × (重なり面積比)
//     減衰係数 k: 洋上 0.04 / 陸上 0.075 (WAsP推奨値)
//     複数ウェイクの重畳: 二乗和平方根 (Katić et al. 1986)
//  4. 風速出現率: ワイブル分布 f(v)=(k/C)(v/C)^(k-1)·e^(-(v/C)^k)
//     (NEDO洋上風況マップ NeoWINS と同じパラメータ表現)
//
// 座標系: X=東+, Z=南+, Y=上 (単位m)。
// 風向は気象学的風向 (風が吹いて「来る」方角、北=0°、時計回り)。
// =====================================================================

const KAPPA = 0.4; // カルマン定数

// 風向 [deg] → 流れの単位ベクトル (fx, fz)  ※風が「向かう」方向
function windFlowVector(dirDeg) {
  const th = dirDeg * Math.PI / 180;
  return { fx: -Math.sin(th), fz: Math.cos(th) };
}

// 対数則: 基準高さ zRef の風速に対する高さ z の倍率 (どちらも地面からの高さ)
function logProfileFactor(z, zRef, z0) {
  const zz = Math.max(z, z0 * 2);
  return Math.log(zz / z0) / Math.log(Math.max(zRef, z0 * 2) / z0);
}

// 乱流強度の簡易推定 (中立成層: TI ≈ 1/ln(z/z0))
function ambientTI(z, z0) {
  return 1 / Math.log(Math.max(z, z0 * 2) / z0);
}

// 空気密度 [kg/m^3] — 標高と気温から (国際標準大気)
function airDensity(elevM, tempC) {
  const T = (tempC ?? 15) + 273.15;
  const p = 101325 * Math.pow(1 - 2.25577e-5 * Math.max(0, elevM), 5.25588);
  return p / (287.05 * T);
}

// ---------------------------------------------------------------------
// 地形オブジェクト
//  { kind: 'flat' }                                     … 洋上 (平坦)
//  { kind: 'hills', hills: [{x,z,height,sigma}] }       … 手動のガウス山
//  { kind: 'grid', n, size, data: Float32Array,         … 実地形 (DEMグリッド)
//    baseElev, maxH, meta: {lat, lon, sizeM, src} }
// グリッドの data は基準標高 baseElev を引いた相対値 [m]。
// ---------------------------------------------------------------------

const FLAT_TERRAIN = { kind: 'flat', baseElev: 0 };

function hillsTerrain(hills) {
  return { kind: 'hills', hills: hills || [], baseElev: 0 };
}

// アプリ状態 → 地形オブジェクト (main/scene3d共通ヘルパ)
function stateTerrain(state) {
  if (state.mode !== 'onshore') return FLAT_TERRAIN;
  return state.terrainGrid || hillsTerrain(state.hills);
}

// グリッドの双一次補間 (範囲外は端の値)
function gridHeightAt(t, x, z) {
  const n = t.n, half = t.size / 2;
  let gx = (x + half) / t.size * (n - 1);
  let gz = (z + half) / t.size * (n - 1);
  gx = Math.min(n - 1.001, Math.max(0, gx));
  gz = Math.min(n - 1.001, Math.max(0, gz));
  const i = Math.floor(gx), j = Math.floor(gz);
  const fx = gx - i, fz = gz - j;
  const d = t.data;
  return d[j * n + i] * (1 - fx) * (1 - fz) + d[j * n + i + 1] * fx * (1 - fz)
       + d[(j + 1) * n + i] * (1 - fx) * fz + d[(j + 1) * n + i + 1] * fx * fz;
}

// 地形の標高 [m] (基準標高からの相対値)
function terrainHeight(terrain, x, z) {
  if (!terrain || terrain.kind === 'flat') return 0;
  if (terrain.kind === 'grid') return gridHeightAt(terrain, x, z);
  let h = 0;
  for (const hill of terrain.hills) {
    const dx = x - hill.x, dz = z - hill.z;
    h += hill.height * Math.exp(-(dx * dx + dz * dz) / (2 * hill.sigma * hill.sigma));
  }
  return h;
}

// 地形による増速/遮蔽係数のディスパッチ
// 戻り値: { factor: 風速倍率, addTI: 付加乱流強度 }
function terrainSpeedup(terrain, x, z, za, flow) {
  if (!terrain || terrain.kind === 'flat') return { factor: 1, addTI: 0 };
  if (terrain.kind === 'grid') return gridSpeedup(terrain, x, z, za, flow);
  return hillSpeedupFactor(terrain.hills, x, z, za, flow);
}

// ---- 実地形 (DEMグリッド) 用の増速/遮蔽モデル ----
// 山頂増速: 風上勾配Φの線形化 ΔS=2Φ (EN 1991-1-4 の地形係数・
//   Taylor & Lee ガイドラインと同系)。Φ>0.3 は剥離とみなし頭打ち。
// 風上遮蔽: 風上により高い地形がある場合、遮蔽角に比例した欠損が
//   回復長 ~15Δh で減衰 (丘後流の実測レンジ 10〜20H に基づく)。
function gridSpeedup(terrain, x, z, za, flow) {
  const up = d => gridHeightAt(terrain, x - flow.fx * d, z - flow.fz * d);
  const h0 = gridHeightAt(terrain, x, z);

  // 風上勾配 (2スケール平均で数値ノイズを均す)
  const phi1 = (h0 - up(400)) / 400;
  const phi2 = (h0 - up(800)) / 800;
  const phi = Math.max(0, (phi1 + phi2) / 2);
  const dS = 2 * Math.min(0.3, phi);
  let factor = 1 + dS * Math.exp(-3 * za / 600);

  // 風上遮蔽 (複数距離をスキャンし最大の欠損を採用)
  let deficit = 0;
  for (const d of [300, 600, 1200, 2400, 4800]) {
    const dh = up(d) - (h0 + za * 0.7); // ロータ高さぶんは遮蔽されにくい
    if (dh > 20) {
      const def = Math.min(0.6, 1.6 * dh / d) * Math.exp(-d / (15 * dh));
      if (def > deficit) deficit = def;
    }
  }
  factor *= (1 - deficit);
  return { factor: Math.min(2.5, Math.max(0.05, factor)), addTI: deficit * 0.4 };
}

// ---- 手動地形 (ガウス山) 用: Taylor & Lee (1984) ガイドライン ----
// (x,z): 水平位置, za: 局所地面からの高さ, flow: 流れ単位ベクトル
function hillSpeedupFactor(hills, x, z, za, flow) {
  let factor = 1.0;
  let addTI = 0;
  for (const hill of hills) {
    const dx = x - hill.x, dz = z - hill.z;
    const r2 = dx * dx + dz * dz;
    const sigma = hill.sigma;

    // ガウス丘の半値幅 L1 (山頂から高さH/2までの水平距離)
    const L1 = 1.1774 * sigma;
    // 最大斜度 (r=σ で H/σ·e^-0.5 ≈ 0.607H/σ)
    const slope = 0.6065 * hill.height / sigma;
    // 斜度0.3超は剥離域 → 増速に効く実効高さを頭打ち (WAsPと同じ扱い)
    const Heff = slope > 0.3 ? 0.3 * sigma / 0.6065 : hill.height;

    // --- 山頂増速 (Taylor & Lee: ΔS_max = B·H/L1, 3D丘 B=1.6) ---
    const dSmax = 1.6 * Heff / L1;
    // 増速は山体近傍に集中 (山頂で最大、裾野でゼロへ)
    const wCrest = Math.exp(-r2 / (2 * sigma * sigma));
    // 鉛直減衰 e^(-A·z/L1), 3D丘 A=4
    const vert = Math.exp(-4 * za / L1);
    factor *= (1 + dSmax * wCrest * vert);

    // --- 風下遮蔽 (丘のウェイク) ---
    // 流れ方向の座標 s (山頂基準, 下流+) と横方向オフセット c
    const s = dx * flow.fx + dz * flow.fz;
    const c = dx * flow.fz - dz * flow.fx;
    if (s > 0.5 * sigma) {
      // 遮蔽の強さ: 剥離 (slope>0.3) で最大50%、緩斜面は斜度に比例して最大30%
      const shelter = slope > 0.3 ? 0.5 : 0.3 * (slope / 0.3);
      // 回復長: 山の高さの約12倍 (丘後流の実測レンジ 10〜20H)
      const Lw = Math.max(8 * sigma, 12 * hill.height);
      const sw = s - 0.5 * sigma;
      const decayS = Math.exp(-sw / Lw);
      // 横幅は山幅で始まり下流で緩やかに拡大
      const width = sigma * (1 + 0.4 * sw / Math.max(sigma, 1));
      const lateral = Math.exp(-(c * c) / (2 * width * width));
      // 鉛直: 後流の厚さは山の高さ程度
      const vertW = Math.exp(-za / Math.max(hill.height, 1));
      const deficit = shelter * decayS * lateral * vertW;
      factor *= (1 - deficit);
      addTI += (slope > 0.3 ? 0.25 : 0.10) * decayS * lateral * vertW;
    }
  }
  return { factor: Math.min(2.5, Math.max(0.05, factor)), addTI };
}

// ---------------------------------------------------------------------
// Jensen / Park ウェイクモデル
// ---------------------------------------------------------------------

// 2円の重なり面積 (半径R, r / 中心距離d)
function circleOverlapArea(R, r, d) {
  if (d >= R + r) return 0;
  if (d <= Math.abs(R - r)) {
    const m = Math.min(R, r);
    return Math.PI * m * m;
  }
  const R2 = R * R, r2 = r * r;
  const x = (R2 - r2 + d * d) / (2 * d);
  const y = Math.sqrt(Math.max(0, R2 - x * x));
  return R2 * Math.acos(Math.min(1, Math.max(-1, x / R)))
       + r2 * Math.acos(Math.min(1, Math.max(-1, (d - x) / r)))
       - d * y;
}

// ---------------------------------------------------------------------
// ファーム全体の計算
//
// turbines: [{ id, x, z, model }]
// env: {
//   mode: 'offshore'|'onshore',
//   uHubRef:  平地(海上)基準のハブ高さ風速 [m/s],
//   dirDeg:   風向 [deg],
//   z0:       粗度長 [m],
//   wakeK:    ウェイク減衰係数,
//   tempC:    気温,
//   hills:    山リスト (onshoreのみ),
//   refHub:   基準ハブ高さ [m] (uHubRefを定義した高さ)
// }
//
// 戻り値: { turbines: [{... uAmb, uEff, deficit, powerKw, powerNoWakeKw,
//                        elev, rho, ti, rpm }], totalKw, totalNoWakeKw }
// ---------------------------------------------------------------------

function computeFarm(turbines, env) {
  const flow = windFlowVector(env.dirDeg);
  const terrain = env.terrain ||
    (env.mode === 'onshore' ? hillsTerrain(env.hills) : FLAT_TERRAIN);

  // 各風車の周囲状態 (地形増速まで、ウェイクなし)
  const st = turbines.map((t, i) => {
    const model = t.model;
    const elev = terrainHeight(terrain, t.x, t.z);
    const hubY = elev + model.hubHeight; // ドメイン内の絶対ハブ高さ
    // 対数則: 基準ハブ高さ→この機種のハブ高さ (地面からの高さで評価)
    const prof = logProfileFactor(model.hubHeight, env.refHub, env.z0);
    const hs = terrainSpeedup(terrain, t.x, t.z, model.hubHeight, flow);
    const uAmb = env.uHubRef * prof * hs.factor;
    const rho = airDensity((terrain.baseElev || 0) + hubY, env.tempC);
    const ti = ambientTI(model.hubHeight, env.z0) + hs.addTI;
    return {
      idx: i, t, model, elev, hubY,
      s: t.x * flow.fx + t.z * flow.fz,          // 流れ方向座標
      c: t.x * flow.fz - t.z * flow.fx,          // 横方向座標
      uAmb, rho, ti, terrainFac: hs.factor,
      uEff: uAmb, deficit: 0
    };
  });

  // 上流から順に処理
  const order = [...st].sort((a, b) => a.s - b.s);
  for (let i = 0; i < order.length; i++) {
    const me = order[i];
    let sumSq = 0;
    for (let j = 0; j < i; j++) {
      const up = order[j];
      const dxs = me.s - up.s;             // 流下距離
      if (dxs <= 1) continue;
      const r0 = up.model.rotorDiameter / 2;
      const rw = r0 + env.wakeK * dxs;     // ウェイク半径
      // 横 + 鉛直の中心距離。鉛直はハブの対地高さで比較
      // (ウェイクは地形に沿って流下する近似 — WAsP等と同じ扱い)
      const dLat = me.c - up.c;
      const dVert = me.model.hubHeight - up.model.hubHeight;
      const d = Math.hypot(dLat, dVert);
      const rMe = me.model.rotorDiameter / 2;
      const aOv = circleOverlapArea(rw, rMe, d);
      if (aOv <= 0) continue;
      const aRotor = Math.PI * rMe * rMe;
      const ct = Math.min(0.999, turbineCt(up.model, up.uEff));
      if (ct <= 0) continue;
      const delta = (1 - Math.sqrt(1 - ct)) * Math.pow(r0 / rw, 2) * (aOv / aRotor);
      sumSq += delta * delta;
    }
    me.deficit = Math.min(0.95, Math.sqrt(sumSq));
    me.uEff = me.uAmb * (1 - me.deficit);
  }

  // 出力計算
  let totalKw = 0, totalNoWakeKw = 0, totalFlatKw = 0;
  for (const s of st) {
    s.powerKw = turbinePower(s.model, s.uEff, s.rho);
    s.powerNoWakeKw = turbinePower(s.model, s.uAmb, s.rho);
    // 地形効果なし(平地・基準風速)の出力 — 地形効果KPI用
    const uFlat = env.uHubRef * logProfileFactor(s.model.hubHeight, env.refHub, env.z0);
    s.powerFlatKw = turbinePower(s.model, uFlat, s.rho);
    s.rpm = turbineRpm(s.model, s.uEff);
    totalKw += s.powerKw;
    totalNoWakeKw += s.powerNoWakeKw;
    totalFlatKw += s.powerFlatKw;
  }
  return { turbines: st, totalKw, totalNoWakeKw, totalFlatKw };
}

// 任意地点のハブ高さ相当風速の倍率 (ヒートマップ・粒子用)
// 地形増速 × ウェイク欠損。farmResult は computeFarm の戻り値。
function windFactorAt(x, z, za, env, farmResult) {
  const flow = windFlowVector(env.dirDeg);
  const terrain = env.terrain ||
    (env.mode === 'onshore' ? hillsTerrain(env.hills) : FLAT_TERRAIN);
  const hs = terrainSpeedup(terrain, x, z, za, flow);
  let f = hs.factor;

  if (farmResult) {
    const s = x * flow.fx + z * flow.fz;
    const c = x * flow.fz - z * flow.fx;
    let sumSq = 0;
    for (const up of farmResult.turbines) {
      const dxs = s - up.s;
      if (dxs <= 1) continue;
      const r0 = up.model.rotorDiameter / 2;
      const rw = r0 + env.wakeK * dxs;
      const dLat = c - up.c;
      const dVert = za - up.model.hubHeight; // 対地高さで比較 (地形追従近似)
      const d = Math.hypot(dLat, dVert);
      if (d >= rw) continue;
      const ct = Math.min(0.999, turbineCt(up.model, up.uEff));
      if (ct <= 0) continue;
      const delta = (1 - Math.sqrt(1 - ct)) * Math.pow(r0 / rw, 2);
      sumSq += delta * delta;
    }
    f *= (1 - Math.min(0.95, Math.sqrt(sumSq)));
  }
  return f;
}

// ---------------------------------------------------------------------
// ワイブル分布と年間発電量 (AEP)
// ---------------------------------------------------------------------

function weibullPdf(v, k, C) {
  if (v <= 0) return 0;
  return (k / C) * Math.pow(v / C, k - 1) * Math.exp(-Math.pow(v / C, k));
}

// 平均風速 <v> = C·Γ(1+1/k) → C = mean / Γ(1+1/k)
function weibullScaleFromMean(mean, k) {
  return mean / gammaFn(1 + 1 / k);
}

// ランチョス近似によるガンマ関数
function gammaFn(x) {
  const g = 7;
  const p = [0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gammaFn(1 - x));
  x -= 1;
  let a = p[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += p[i] / (x + i);
  return Math.sqrt(2 * Math.PI) * Math.pow(t, x + 0.5) * Math.exp(-t) * a;
}

// AEP [MWh/年] — 現在の風向のままワイブル分布で風速を積分 (0.5 m/s刻み)
// ※実際のAEPは風配図(全方位)の積分が必要。ここでは簡易評価。
function computeAEP(turbines, env, weibullK, meanV) {
  const C = weibullScaleFromMean(meanV, weibullK);
  const dv = 0.5;
  let farmMwh = 0;
  const perTurbine = new Array(turbines.length).fill(0);
  for (let v = dv / 2; v <= 30; v += dv) {
    const prob = weibullPdf(v, weibullK, C) * dv;
    if (prob < 1e-7) continue;
    const res = computeFarm(turbines, { ...env, uHubRef: v });
    for (let i = 0; i < res.turbines.length; i++) {
      const kw = res.turbines[i].powerKw;
      perTurbine[res.turbines[i].idx] += kw * prob * 8760 / 1000;
      farmMwh += kw * prob * 8760 / 1000;
    }
  }
  return { farmMwh, perTurbine, C };
}
