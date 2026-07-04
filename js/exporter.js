// =====================================================================
// exporter.js — CSV出力 (UTF-8 BOM) / プロジェクト保存・読込
// ファイル名は実行日時 YYYYMMDDHHMMSS を付与
// =====================================================================

function timestampStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// 現在状態 + 風向スイープをCSV出力
function exportCsv(state, env, farmResult, dirSweepData) {
  const lines = [];
  lines.push('# 風力発電シミュレーター出力');
  lines.push(`# モード,${state.mode === 'offshore' ? '洋上' : '陸上(山岳)'}`);
  lines.push(`# 基準風速[m/s],${env.uHubRef}`);
  lines.push(`# 風向[deg],${env.dirDeg}`);
  lines.push(`# 粗度長z0[m],${env.z0}`);
  lines.push(`# ウェイク減衰係数k,${env.wakeK}`);
  lines.push('');
  const baseElev = (env.terrain && env.terrain.baseElev) || 0;
  if (env.terrain && env.terrain.kind === 'grid') {
    lines.push(`# 実地形,${env.terrain.meta.src} 中心(${env.terrain.meta.lat}, ${env.terrain.meta.lon}) ${env.terrain.meta.sizeM / 1000}km四方`);
  }
  lines.push('タービン,X[m],Z[m],地面標高[m],機種,周囲風速[m/s],実効風速[m/s],ウェイク欠損[%],地形増速係数,出力[kW],ウェイクなし出力[kW]');
  for (const s of farmResult.turbines) {
    lines.push([`T${s.idx + 1}`, s.t.x.toFixed(1), s.t.z.toFixed(1), (s.elev + baseElev).toFixed(1),
      s.model.name, s.uAmb.toFixed(2), s.uEff.toFixed(2), (s.deficit * 100).toFixed(1),
      s.terrainFac.toFixed(3), s.powerKw.toFixed(1), s.powerNoWakeKw.toFixed(1)].join(','));
  }
  lines.push('');
  lines.push(`合計出力[kW],${farmResult.totalKw.toFixed(1)}`);
  lines.push(`ウェイクなし合計[kW],${farmResult.totalNoWakeKw.toFixed(1)}`);
  lines.push('');
  if (dirSweepData && dirSweepData.length) {
    lines.push('風向スイープ (現在の風速で風向を一周)');
    lines.push('風向[deg],ファーム合計[MW]');
    dirSweepData.forEach((mw, i) => lines.push(`${i * 5},${mw}`));
  }
  downloadBlob('\ufeff' + lines.join('\r\n'), `wind_sim_${timestampStr()}.csv`, 'text/csv');
}

// プロジェクト保存
function saveProject(state, env, weibull) {
  const data = {
    app: 'jc_wind_sim', version: 1,
    mode: state.mode,
    turbines: state.turbines.map(t => ({ x: +t.x.toFixed(2), z: +t.z.toFixed(2), model: t.model.key })),
    hills: state.hills.map(h => ({ x: +h.x.toFixed(1), z: +h.z.toFixed(1),
      height: h.height, sigma: h.sigma })),
    terrain: state.terrainGrid ? state.terrainGrid.meta : null,
    env: { uHubRef: env.uHubRef, dirDeg: env.dirDeg, z0: env.z0,
      wakeK: env.wakeK, tempC: env.tempC },
    weibull
  };
  downloadBlob(JSON.stringify(data, null, 2), `wind_sim_project_${timestampStr()}.json`, 'application/json');
}
