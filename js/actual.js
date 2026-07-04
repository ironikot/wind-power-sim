// =====================================================================
// actual.js — 実績データ(CSV)の読込・シミュレーションとの比較・自動校正
//
// CSVテンプレート列:
//   TARGET_DATETIME : 日時 (YYYY-MM-DD HH:MM)
//   WNDSPD_NUMBER   : 風速 [m/s] (観測高さは画面で指定、対数則でハブ高さへ換算)
//   WNDDIR_NUMBER   : 風向 [deg, 北=0時計回り] (空欄可 → 現在のスライダー値)
//   ACTUAL_KW       : ファーム実績出力 [kW] (空欄可、比較・校正に使用)
//
// 自動校正: P_sim' = β · P_sim(α·v)
//   α: 風速スケール (観測点→サイトの移設誤差・測器バイアスを吸収)
//   β: 損失係数 (稼働率・電気損失・汚れ等の運転損失を吸収)
//   α×βの2パラメータを実績RMSE最小でグリッドサーチ。
//   WAsP/MASCOT等の外部解析AEPと組む場合の重み付け(アンサンブル)の土台。
// =====================================================================

const Actual = {
  rows: null,        // [{t:Date, v, dir, kw}]
  sims: null,        // Float64Array 各行のシミュ出力[kW]
  dtH: 1,            // 時間刻み [h]
  calib: null,       // {alpha, beta, rmse0, rmse1, bias1}
  scatterChart: null, seriesChart: null,

  // ---------------- テンプレートDL ----------------
  downloadTemplate() {
    const lines = [
      'TARGET_DATETIME,WNDSPD_NUMBER,WNDDIR_NUMBER,ACTUAL_KW',
      '2025-01-01 00:00,7.2,285,8500',
      '2025-01-01 01:00,7.8,290,9800',
      '2025-01-01 02:00,8.1,288,10400',
      '2025-01-01 03:00,6.9,275,7900',
      '2025-01-01 04:00,5.5,270,4800',
      '2025-01-01 05:00,4.2,265,2600'
    ];
    downloadBlob('﻿' + lines.join('\r\n'),
      `wind_actual_template_${timestampStr()}.csv`, 'text/csv');
  },

  // ---------------- CSVパース ----------------
  parse(text) {
    const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));
    if (!lines.length) throw new Error('空のCSVです');
    const header = lines[0].split(',').map(s => s.trim().toUpperCase());
    const col = names => header.findIndex(h => names.some(n => h.includes(n)));
    const ci = {
      t: col(['TARGET_DATETIME', 'DATETIME', '日時']),
      v: col(['WNDSPD', 'WIND_SPEED', '風速']),
      d: col(['WNDDIR', 'WIND_DIR', '風向']),
      kw: col(['ACTUAL', '実績'])
    };
    if (ci.t < 0 || ci.v < 0) throw new Error('TARGET_DATETIME / WNDSPD_NUMBER 列が見つかりません');
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(',');
      const m = (c[ci.t] || '').trim()
        .match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[ T](\d{1,2}):(\d{2})/);
      if (!m) continue;
      const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      const v = parseFloat(c[ci.v]);
      if (!isFinite(v) || v < 0 || v > 80) continue;
      const dir = ci.d >= 0 ? parseFloat(c[ci.d]) : NaN;
      const kw = ci.kw >= 0 ? parseFloat(c[ci.kw]) : NaN;
      rows.push({ t, v, dir: isFinite(dir) ? dir : null, kw: isFinite(kw) ? kw : null });
    }
    if (!rows.length) throw new Error('有効な行がありません (日時形式: YYYY-MM-DD HH:MM)');
    rows.sort((a, b) => a.t - b.t);
    return rows;
  },

  loadText(text) {
    this.rows = this.parse(text);
    this.calib = null;
    // 時間刻みを推定 (中央値)
    if (this.rows.length > 2) {
      const dts = [];
      for (let i = 1; i < Math.min(this.rows.length, 200); i++) {
        dts.push((this.rows[i].t - this.rows[i - 1].t) / 3.6e6);
      }
      dts.sort((a, b) => a - b);
      this.dtH = Math.max(1 / 60, dts[Math.floor(dts.length / 2)] || 1);
    }
    const nAct = this.rows.filter(r => r.kw != null).length;
    const fmt = d => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    document.getElementById('actualStatus').textContent =
      `${this.rows.length}行 (${fmt(this.rows[0].t)}〜${fmt(this.rows[this.rows.length - 1].t)}, ` +
      `刻み${(this.dtH * 60).toFixed(0)}分, 実績値あり${nAct}行)`;
    this.compare();
  },

  // 観測高さ→基準ハブ高さの換算係数
  _convFactor(env) {
    const obsH = parseFloat(document.getElementById('obsHeightInput').value) || env.refHub;
    return logProfileFactor(env.refHub, obsH, env.z0);
  },

  // 全行のシミュレーション出力 (alpha=風速スケール)
  _simulate(rows, env, conv, alpha) {
    const out = new Float64Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const e = { ...env, uHubRef: r.v * conv * alpha,
        dirDeg: r.dir != null ? r.dir : env.dirDeg };
      out[i] = computeFarm(App.state.turbines, e).totalKw;
    }
    return out;
  },

  _metrics(sims, rows, beta) {
    beta = beta || 1;
    let n = 0, sa = 0, ss = 0, se2 = 0, saa = 0, sss = 0, sas = 0;
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i].kw;
      if (a == null) continue;
      const s = sims[i] * beta;
      n++; sa += a; ss += s; se2 += (s - a) * (s - a);
      saa += a * a; sss += s * s; sas += a * s;
    }
    if (!n) return null;
    const cov = sas / n - (sa / n) * (ss / n);
    const va = saa / n - (sa / n) ** 2, vs = sss / n - (ss / n) ** 2;
    return {
      n,
      actMwh: sa * this.dtH / 1000,
      simMwh: ss * this.dtH / 1000,
      biasPct: sa > 0 ? (ss - sa) / sa * 100 : 0,
      rmse: Math.sqrt(se2 / n),
      r: (va > 0 && vs > 0) ? cov / Math.sqrt(va * vs) : 0
    };
  },

  // ---------------- 比較実行 ----------------
  compare() {
    if (!this.rows || !App.state.turbines.length) return;
    const env = buildEnv();
    const conv = this._convFactor(env);
    this.sims = this._simulate(this.rows, env, conv, 1);
    this.render();
  },

  render() {
    const m0 = this._metrics(this.sims, this.rows, 1);
    const el = document.getElementById('cmpMetrics');
    if (!m0) {
      el.innerHTML = '<div class="hint">ACTUAL_KW列(実績)が無いため、シミュレーション値のみ算出しました。' +
        `期間合計 ${Math.round(this.sims.reduce((a, b) => a + b, 0) * this.dtH / 1000).toLocaleString()} MWh</div>`;
      this.updateCharts();
      return;
    }
    const c = this.calib;
    const m1 = c ? this._metrics(this.simsCal, this.rows, c.beta) : null;
    el.innerHTML = `<table class="kpi">
      <tr><td>実績合計</td><td><b>${Math.round(m0.actMwh).toLocaleString()}</b> MWh</td></tr>
      <tr><td>シミュ合計</td><td><b>${Math.round(m0.simMwh).toLocaleString()}</b> MWh</td></tr>
      <tr><td>バイアス</td><td><b>${m0.biasPct >= 0 ? '+' : ''}${m0.biasPct.toFixed(1)}</b> %</td></tr>
      <tr><td>RMSE</td><td><b>${Math.round(m0.rmse).toLocaleString()}</b> kW</td></tr>
      <tr><td>相関 r</td><td><b>${m0.r.toFixed(3)}</b></td></tr>
      ${m1 ? `<tr><td class="warn">校正後バイアス / RMSE</td><td class="warn"><b>${m1.biasPct >= 0 ? '+' : ''}${m1.biasPct.toFixed(1)}% / ${Math.round(m1.rmse).toLocaleString()}kW</b></td></tr>` : ''}
    </table>`;
    this.updateCharts();
  },

  // ---------------- 自動校正 ----------------
  async calibrate() {
    if (!this.rows) { alert('先に実績CSVをロードしてください'); return; }
    const withAct = this.rows.filter(r => r.kw != null);
    if (withAct.length < 24) { alert('実績値(ACTUAL_KW)のある行が少なすぎます (24行以上必要)'); return; }
    const btn = document.getElementById('calibBtn');
    btn.disabled = true;
    const out = document.getElementById('calibResult');
    try {
      // 行数が多い場合は等間隔サンプリング
      const stride = Math.max(1, Math.floor(withAct.length / 1500));
      const sample = withAct.filter((_, i) => i % stride === 0);
      const env = buildEnv();
      const conv = this._convFactor(env);
      let best = null;
      const alphas = [];
      for (let a = 0.70; a <= 1.301; a += 0.02) alphas.push(+a.toFixed(2));
      for (let k = 0; k < alphas.length; k++) {
        const alpha = alphas[k];
        const sims = this._simulate(sample, env, conv, alpha);
        // βは閉形式 (最小二乗) で最適化
        let ss = 0, sas = 0;
        for (let i = 0; i < sample.length; i++) { ss += sims[i] * sims[i]; sas += sims[i] * sample[i].kw; }
        const beta = Math.min(1.15, Math.max(0.5, ss > 0 ? sas / ss : 1));
        let se2 = 0;
        for (let i = 0; i < sample.length; i++) se2 += (beta * sims[i] - sample[i].kw) ** 2;
        const rmse = Math.sqrt(se2 / sample.length);
        if (!best || rmse < best.rmse) best = { alpha, beta, rmse };
        out.textContent = `校正中... α=${alpha.toFixed(2)} (${k + 1}/${alphas.length})`;
        if (k % 4 === 3) await new Promise(r => setTimeout(r, 0)); // UI更新
      }
      // 全行に校正を適用した系列を保持
      this.simsCal = this._simulate(this.rows, env, conv, best.alpha);
      const m0 = this._metrics(this.sims, this.rows, 1);
      const m1 = this._metrics(this.simsCal, this.rows, best.beta);
      this.calib = { alpha: best.alpha, beta: best.beta };
      // 校正後AEP (ワイブルタブの設定を利用)
      const wk = parseFloat(document.getElementById('weibullKRange').value);
      const mv = parseFloat(document.getElementById('meanWindRange').value);
      const aep = computeAEP(App.state.turbines, env, wk, mv * best.alpha);
      const aepCal = aep.farmMwh * best.beta;
      out.innerHTML = `<table class="kpi">
        <tr><td>風速スケール α</td><td><b>${best.alpha.toFixed(2)}</b></td></tr>
        <tr><td>損失係数 β</td><td><b>${best.beta.toFixed(3)}</b></td></tr>
        <tr><td>RMSE</td><td><b>${Math.round(m0.rmse).toLocaleString()} → ${Math.round(m1.rmse).toLocaleString()}</b> kW</td></tr>
        <tr><td>バイアス</td><td><b>${m0.biasPct.toFixed(1)} → ${m1.biasPct.toFixed(1)}</b> %</td></tr>
        <tr><td>校正後AEP (β適用)</td><td><b>${Math.round(aepCal).toLocaleString()}</b> MWh/年</td></tr>
      </table>
      <div class="hint">α&gt;1は観測点よりサイトの風が強いこと、β&lt;1は運転損失(稼働率・電気損失等)を意味します。βが0.85を大きく下回る場合は機種・レイアウト・地形設定の見直しを推奨。</div>`;
      this.render();
    } catch (e) {
      out.textContent = '校正エラー: ' + e.message;
    } finally {
      btn.disabled = false;
    }
  },

  // ---------------- チャート ----------------
  _ensureCharts() {
    if (this.scatterChart) return;
    const common = { responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { labels: { boxWidth: 10, font: { size: 9 } } } } };
    this.scatterChart = new Chart(document.getElementById('cmpScatter'), {
      type: 'scatter',
      data: { datasets: [
        { label: 'シミュ vs 実績', data: [], pointRadius: 2, pointBackgroundColor: 'rgba(63,167,255,0.55)' },
        { label: '校正後', data: [], pointRadius: 2, pointBackgroundColor: 'rgba(255,177,63,0.55)' },
        { label: 'y=x', data: [], type: 'line', pointRadius: 0, borderColor: '#666', borderDash: [4, 4] }
      ]},
      options: { ...common, scales: {
        x: { type: 'linear', title: { display: true, text: '実績 [MW]', font: { size: 9 } }, ticks: { font: { size: 8 } } },
        y: { title: { display: true, text: 'シミュ [MW]', font: { size: 9 } }, ticks: { font: { size: 8 } } } } }
    });
    this.seriesChart = new Chart(document.getElementById('cmpSeries'), {
      type: 'line',
      data: { labels: [], datasets: [
        { label: '実績 [MWh]', data: [], borderColor: '#7fd99a', pointRadius: 0, tension: 0.2 },
        { label: 'シミュ [MWh]', data: [], borderColor: '#3fa7ff', pointRadius: 0, tension: 0.2 },
        { label: '校正後 [MWh]', data: [], borderColor: '#ffb13f', pointRadius: 0, tension: 0.2 }
      ]},
      options: { ...common, scales: {
        x: { ticks: { font: { size: 8 }, maxTicksLimit: 8 } },
        y: { ticks: { font: { size: 8 } }, beginAtZero: true } } }
    });
  },

  updateCharts() {
    this._ensureCharts();
    const rows = this.rows, sims = this.sims;
    const c = this.calib;

    // 散布図 (最大800点に間引き)
    const pts = [], ptsCal = [];
    let maxV = 0;
    const withAct = [];
    for (let i = 0; i < rows.length; i++) if (rows[i].kw != null) withAct.push(i);
    const stride = Math.max(1, Math.floor(withAct.length / 800));
    for (let k = 0; k < withAct.length; k += stride) {
      const i = withAct[k];
      const a = rows[i].kw / 1000, s = sims[i] / 1000;
      pts.push({ x: a, y: s });
      if (c && this.simsCal) ptsCal.push({ x: a, y: this.simsCal[i] * c.beta / 1000 });
      maxV = Math.max(maxV, a, s);
    }
    this.scatterChart.data.datasets[0].data = pts;
    this.scatterChart.data.datasets[1].data = ptsCal;
    this.scatterChart.data.datasets[2].data = [{ x: 0, y: 0 }, { x: maxV, y: maxV }];
    this.scatterChart.update();

    // 時系列 (日毎、62日超は月毎に集計)
    const buckets = new Map();
    const spanDays = (rows[rows.length - 1].t - rows[0].t) / 8.64e7;
    const keyFn = spanDays > 62
      ? d => `${d.getFullYear()}/${d.getMonth() + 1}`
      : d => `${d.getMonth() + 1}/${d.getDate()}`;
    for (let i = 0; i < rows.length; i++) {
      const key = keyFn(rows[i].t);
      let b = buckets.get(key);
      if (!b) { b = { act: 0, sim: 0, cal: 0, hasAct: false }; buckets.set(key, b); }
      b.sim += sims[i] * this.dtH / 1000;
      if (c && this.simsCal) b.cal += this.simsCal[i] * c.beta * this.dtH / 1000;
      if (rows[i].kw != null) { b.act += rows[i].kw * this.dtH / 1000; b.hasAct = true; }
    }
    const labels = [...buckets.keys()];
    this.seriesChart.data.labels = labels;
    this.seriesChart.data.datasets[0].data = labels.map(k => buckets.get(k).hasAct ? +buckets.get(k).act.toFixed(1) : null);
    this.seriesChart.data.datasets[1].data = labels.map(k => +buckets.get(k).sim.toFixed(1));
    this.seriesChart.data.datasets[2].data = c ? labels.map(k => +buckets.get(k).cal.toFixed(1)) : [];
    this.seriesChart.update();
  }
};
