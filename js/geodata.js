// =====================================================================
// geodata.js — 実地形の読込 (標高タイル → DEMグリッド)
//
// データ源:
//  1. 国土地理院 標高タイル dem_png (DEM10B, 約10mメッシュ, 日本国内)
//     https://cyberjapandata.gsi.go.jp/xyz/dem_png/{z}/{x}/{y}.png
//     標高 = (R·2^16 + G·2^8 + B)·0.01m、2^23は無効値(海など)
//     出典表示: 国土地理院「標高タイル」
//  2. フォールバック: AWS Terrain Tiles (Terrarium, 全球)
//     https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
//     標高 = (R·256 + G + B/256) − 32768
// どちらもCORS対応・APIキー不要。
// =====================================================================

const GeoData = {

  // ---- 取得済みDEMグリッドのローカルキャッシュ (localStorage, LRU 6件) ----
  _cacheKey(lat, lon, sizeM, zoom) {
    return `jcws_dem_${lat.toFixed(4)}_${lon.toFixed(4)}_${sizeM}_${zoom}`;
  },

  _cacheGet(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      const bin = atob(obj.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const data = new Float32Array(bytes.buffer);
      // LRU更新
      obj.at = Date.now();
      localStorage.setItem(key, JSON.stringify(obj));
      return { kind: 'grid', n: obj.n, size: obj.size, data,
        baseElev: obj.baseElev, maxH: obj.maxH, meta: obj.meta };
    } catch (e) { return null; }
  },

  _cachePut(key, t) {
    try {
      const bytes = new Uint8Array(t.data.buffer);
      let bin = '';
      const CH = 8192;
      for (let i = 0; i < bytes.length; i += CH) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      }
      const obj = { n: t.n, size: t.size, baseElev: t.baseElev, maxH: t.maxH,
        meta: t.meta, at: Date.now(), b64: btoa(bin) };
      // 古いエントリを間引き (最大6件)
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('jcws_dem_')) keys.push(k);
      }
      if (keys.length >= 6) {
        keys.sort((a, b) => (JSON.parse(localStorage.getItem(a)).at || 0)
                          - (JSON.parse(localStorage.getItem(b)).at || 0));
        localStorage.removeItem(keys[0]);
      }
      localStorage.setItem(key, JSON.stringify(obj));
    } catch (e) { /* 容量超過などは無視 (キャッシュなしで続行) */ }
  },

  // 緯度経度 → Webメルカトルのワールドピクセル座標
  _toWorldPx(lat, lon, zoom) {
    const scale = 256 * Math.pow(2, zoom);
    const s = Math.sin(lat * Math.PI / 180);
    return {
      px: (lon + 180) / 360 * scale,
      py: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale
    };
  },

  // タイル画像を読み込んでImageDataに (失敗時null)
  _loadTile(url) {
    return new Promise(resolve => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const cv = document.createElement('canvas');
          cv.width = 256; cv.height = 256;
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0);
          resolve(ctx.getImageData(0, 0, 256, 256));
        } catch (e) { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = url;
    });
  },

  _decodeGSI(r, g, b) {
    const x = r * 65536 + g * 256 + b;
    if (x === 8388608) return 0;              // 無効値 (海など)
    return (x < 8388608 ? x : x - 16777216) * 0.01;
  },

  _decodeTerrarium(r, g, b) {
    return (r * 256 + g + b / 256) - 32768;
  },

  // 実地形グリッドを構築
  // lat0/lon0: 中心座標, sizeM: 一辺[m], onProgress(msg)
  async loadRealTerrain(lat0, lon0, sizeM, onProgress) {
    const zoom = sizeM <= 6500 ? 14 : 13;

    // キャッシュがあればネット取得せず再利用 (オフラインでも動作)
    const ck = this._cacheKey(lat0, lon0, sizeM, zoom);
    const cached = this._cacheGet(ck);
    if (cached) {
      cached.meta.fromCache = true;
      return cached;
    }

    const n = 257; // グリッド解像度 (257×257)
    const mPerDegLat = 111320;
    const mPerDegLon = 111320 * Math.cos(lat0 * Math.PI / 180);

    // 必要タイル範囲 (四隅から)
    const half = sizeM / 2;
    const latN = lat0 + half / mPerDegLat, latS = lat0 - half / mPerDegLat;
    const lonW = lon0 - half / mPerDegLon, lonE = lon0 + half / mPerDegLon;
    const pNW = this._toWorldPx(latN, lonW, zoom);
    const pSE = this._toWorldPx(latS, lonE, zoom);
    const tx0 = Math.floor(pNW.px / 256), tx1 = Math.floor(pSE.px / 256);
    const ty0 = Math.floor(pNW.py / 256), ty1 = Math.floor(pSE.py / 256);
    const total = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
    if (total > 64) throw new Error('範囲が広すぎます (タイル数 ' + total + ')');

    // タイル取得 (GSI優先 → Terrarium)
    const tiles = new Map(); // key "tx_ty" → {img: ImageData, src: 'gsi'|'aws'}
    let done = 0, gsiCount = 0, awsCount = 0;
    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        jobs.push((async () => {
          let img = await this._loadTile(
            `https://cyberjapandata.gsi.go.jp/xyz/dem_png/${zoom}/${tx}/${ty}.png`);
          let src = 'gsi';
          if (!img) {
            img = await this._loadTile(
              `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${tx}/${ty}.png`);
            src = 'aws';
          }
          if (img) (src === 'gsi' ? gsiCount++ : awsCount++);
          tiles.set(tx + '_' + ty, img ? { img, src } : null);
          done++;
          if (onProgress) onProgress(`標高タイル取得中 ${done}/${total}`);
        })());
      }
    }
    await Promise.all(jobs);
    if (gsiCount + awsCount === 0) throw new Error('標高タイルを取得できませんでした (ネットワーク/座標を確認)');

    // グリッドへサンプリング (最近傍画素)
    const data = new Float32Array(n * n);
    let minH = Infinity, maxAbs = -Infinity;
    for (let j = 0; j < n; j++) {
      const z = -half + sizeM * j / (n - 1);          // 南+
      const lat = lat0 - z / mPerDegLat;
      for (let i = 0; i < n; i++) {
        const x = -half + sizeM * i / (n - 1);        // 東+
        const lon = lon0 + x / mPerDegLon;
        const p = this._toWorldPx(lat, lon, zoom);
        const tx = Math.floor(p.px / 256), ty = Math.floor(p.py / 256);
        const t = tiles.get(tx + '_' + ty);
        let h = 0;
        if (t) {
          const ix = Math.min(255, Math.max(0, Math.floor(p.px - tx * 256)));
          const iy = Math.min(255, Math.max(0, Math.floor(p.py - ty * 256)));
          const o = (iy * 256 + ix) * 4;
          const d = t.img.data;
          h = t.src === 'gsi' ? this._decodeGSI(d[o], d[o + 1], d[o + 2])
                              : this._decodeTerrarium(d[o], d[o + 1], d[o + 2]);
        }
        if (h < -50 || !isFinite(h)) h = 0;           // 海・異常値
        data[j * n + i] = h;
        if (h < minH) minH = h;
        if (h > maxAbs) maxAbs = h;
      }
    }

    // 基準標高 (最低点) を引いて相対グリッドに
    const baseElev = Math.max(0, minH);
    let maxH = 0;
    for (let k = 0; k < data.length; k++) {
      data[k] = Math.max(0, data[k] - baseElev);
      if (data[k] > maxH) maxH = data[k];
    }

    const result = {
      kind: 'grid', n, size: sizeM, data, baseElev, maxH,
      meta: { lat: lat0, lon: lon0, sizeM, zoom,
        src: gsiCount >= awsCount ? '国土地理院DEM10B' : 'AWS Terrain Tiles' }
    };
    this._cachePut(ck, result);
    return result;
  }
};
