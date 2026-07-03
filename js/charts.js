// =====================================================================
// charts.js — Chart.js によるグラフ描画
//  1. タービン別出力 (ウェイクなし理論値との比較バー)
//  2. 風向スイープ (0-360°で回した時のファーム合計出力)
//  3. パワーカーブと各タービンの動作点
// =====================================================================

const ChartsUI = {
  barChart: null, dirChart: null, curveChart: null,

  init() {
    const common = {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { labels: { boxWidth: 12, font: { size: 10 } } } }
    };

    this.barChart = new Chart(document.getElementById('barChart'), {
      type: 'bar',
      data: { labels: [], datasets: [
        { label: 'ウェイク・地形なし', data: [], backgroundColor: 'rgba(150,170,200,0.45)' },
        { label: '実効出力', data: [], backgroundColor: [] }
      ]},
      options: { ...common,
        scales: {
          x: { ticks: { font: { size: 10 } } },
          y: { title: { display: true, text: 'MW', font: { size: 10 } }, beginAtZero: true }
        }
      }
    });

    this.dirChart = new Chart(document.getElementById('dirChart'), {
      type: 'line',
      data: { labels: [], datasets: [
        { label: 'ファーム合計 [MW]', data: [], borderColor: '#2b7de9',
          backgroundColor: 'rgba(43,125,233,0.12)', fill: true, pointRadius: 0, tension: 0.25 },
        { label: '現在の風向', data: [], borderColor: '#e0442b', backgroundColor: '#e0442b',
          pointRadius: 5, showLine: false, type: 'scatter' }
      ]},
      options: { ...common,
        scales: {
          x: { title: { display: true, text: '風向 [°] (N=0, E=90)', font: { size: 10 } },
               ticks: { font: { size: 9 }, maxTicksLimit: 13 } },
          y: { title: { display: true, text: 'MW', font: { size: 10 } }, beginAtZero: true }
        }
      }
    });

    this.curveChart = new Chart(document.getElementById('curveChart'), {
      type: 'line',
      data: { labels: [], datasets: [
        { label: 'パワーカーブ', data: [], borderColor: '#666',
          pointRadius: 0, tension: 0.15 },
        { label: '各タービン動作点', data: [], type: 'scatter',
          pointRadius: 5, pointBackgroundColor: [] }
      ]},
      options: { ...common,
        parsing: false,
        scales: {
          x: { type: 'linear', min: 0, max: 27,
               title: { display: true, text: 'ハブ高さ風速 [m/s]', font: { size: 10 } },
               ticks: { font: { size: 9 } } },
          y: { title: { display: true, text: 'MW', font: { size: 10 } }, beginAtZero: true }
        }
      }
    });
  },

  updateBar(farmResult) {
    const ts = farmResult.turbines;
    this.barChart.data.labels = ts.map(s => `T${s.idx + 1}`);
    this.barChart.data.datasets[0].data = ts.map(s => s.powerFlatKw / 1000);
    this.barChart.data.datasets[1].data = ts.map(s => s.powerKw / 1000);
    this.barChart.data.datasets[1].backgroundColor = ts.map(s => PCS_COLORS[s.idx % PCS_COLORS.length]);
    this.barChart.update();
  },

  // 風向スイープ: 5°刻みでファーム計算
  updateDirSweep(turbines, env) {
    const labels = [], data = [];
    for (let d = 0; d < 360; d += 5) {
      labels.push(d);
      const r = computeFarm(turbines, { ...env, dirDeg: d });
      data.push(+(r.totalKw / 1000).toFixed(2));
    }
    this.dirChart.data.labels = labels;
    this.dirChart.data.datasets[0].data = data;
    this.dirChart.update();
    this.updateDirMarker(env.dirDeg);
    return data;
  },

  // 現在風向のマーカーのみ更新 (スイープ再計算なし)
  updateDirMarker(dirDeg) {
    const labels = this.dirChart.data.labels;
    const data = this.dirChart.data.datasets[0].data;
    if (!labels.length) return;
    const idx = Math.round((((dirDeg % 360) + 360) % 360) / 5) % labels.length;
    this.dirChart.data.datasets[1].data = labels.map((d, i) => i === idx ? data[i] : null);
    this.dirChart.update();
  },

  updateCurve(farmResult, fallbackModel, rho) {
    // ファーム内の機種を列挙 (混在対応) — 機種ごとに1本のカーブ
    const models = [];
    for (const s of farmResult.turbines) {
      if (!models.includes(s.model)) models.push(s.model);
    }
    if (!models.length) models.push(fallbackModel);

    const lineColors = ['#888', '#b8a04a'];
    const curveSets = models.map((m, mi) => {
      const curve = [];
      for (let v = 0; v <= 27; v += 0.25) {
        curve.push({ x: v, y: turbinePower(m, v, rho) / 1000 });
      }
      return { label: m.name.replace(' 参照風車', ''), data: curve,
        borderColor: lineColors[mi % lineColors.length], pointRadius: 0, tension: 0.15 };
    });

    this.curveChart.data.datasets = [
      ...curveSets,
      { label: '各タービン動作点', type: 'scatter', pointRadius: 5,
        data: farmResult.turbines.map(s => ({ x: s.uEff, y: s.powerKw / 1000 })),
        pointBackgroundColor: farmResult.turbines.map(s => PCS_COLORS[s.idx % PCS_COLORS.length]) }
    ];
    this.curveChart.update();
  }
};
