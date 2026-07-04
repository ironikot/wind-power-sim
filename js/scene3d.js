// =====================================================================
// scene3d.js — Three.js 3Dシーン
// 海面 / 山岳地形、風車 (回転ブレード・ヨー追従)、ウェイク可視化、
// 風の流れ粒子、風速ヒートマップ、配置・ドラッグ操作
// 座標系: X=東+, Z=南+, Y=上 (three.jsのZ+を南とみなす)
// =====================================================================

const PCS_COLORS = ['#e6194b','#3cb44b','#4363d8','#f58231','#911eb4',
  '#42d4f4','#f032e6','#bfef45','#fabed4','#469990','#dcbeb4','#9a6324',
  '#fffac8','#800000','#aaffc3','#808000','#ffd8b1','#000075'];

const Scene3D = {
  renderer: null, scene: null, camera: null, controls: null,
  groundMesh: null, seaGeoBase: null, contourGroup: null,
  turbineGroups: [], wakeMeshes: [], labelSprites: [], hillMarkers: [],
  showContours: true,
  particles: null, particleData: null,
  domain: 8000,
  state: null, farmResult: null, env: null,
  interactionMode: 'orbit',
  callbacks: {},
  dragging: null, raycaster: null, pointer: null,
  colorMode: 'normal', // 'normal' | 'heat'
  showWake: true, showParticles: true,
  clock: null, elapsed: 0,

  init(container, callbacks) {
    this.callbacks = callbacks || {};
    const w = container.clientWidth, h = container.clientHeight;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x9ec8e8);
    this.scene.fog = new THREE.Fog(0x9ec8e8, 6000, 16000);

    this.camera = new THREE.PerspectiveCamera(55, w / h, 1, 40000);
    this.camera.position.set(-2500, 1800, -3200);

    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 200, 0);
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.update();

    const hemi = new THREE.HemisphereLight(0xffffff, 0x445544, 0.65);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 0.7);
    sun.position.set(-3000, 5000, -2000);
    this.scene.add(sun);

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.clock = new THREE.Clock();

    const el = this.renderer.domElement;
    el.addEventListener('pointerdown', e => this.onPointerDown(e));
    el.addEventListener('pointermove', e => this.onPointerMove(e));
    el.addEventListener('pointerup', () => this.onPointerUp());
    window.addEventListener('resize', () => {
      const w2 = container.clientWidth, h2 = container.clientHeight;
      if (w2 < 2 || h2 < 2) return; // パネル折りたたみ等でサイズ0の時は無視
      this.camera.aspect = w2 / h2;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w2, h2);
    });

    const animate = () => {
      requestAnimationFrame(animate);
      this.tick(Math.min(this.clock.getDelta(), 0.1));
    };
    animate();
  },

  setInteractionMode(m) {
    this.interactionMode = m;
    this.controls.enabled = (m === 'orbit');
    this.renderer.domElement.style.cursor = m === 'orbit' ? 'grab' : (m === 'select' ? 'pointer' : 'crosshair');
  },

  // ================= 地形 =================
  rebuildTerrain(state) {
    this.state = state;
    if (this.groundMesh) { this.scene.remove(this.groundMesh); this.groundMesh.geometry.dispose(); }
    this.hillMarkers.forEach(m => this.scene.remove(m));
    this.hillMarkers = [];

    const terrain = stateTerrain(state);
    this.domain = state.mode === 'offshore' ? 9000
      : (terrain.kind === 'grid' ? terrain.size : 6000);
    const seg = 140;
    const geo = new THREE.PlaneGeometry(this.domain, this.domain, seg, seg);
    geo.rotateX(-Math.PI / 2); // XZ平面へ (回転後 z = -元のy)

    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    let maxH = 1;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      const hgt = terrainHeight(terrain, x, z);
      pos.setY(i, hgt);
      if (hgt > maxH) maxH = hgt;
    }
    this.terrainMaxH = maxH;
    geo.computeVertexNormals();
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.paintGround(geo, state);

    const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.groundMesh = new THREE.Mesh(geo, mat);
    this.scene.add(this.groundMesh);
    this.seaGeoBase = null;
    if (state.mode === 'offshore') {
      // 波アニメーション用に元座標を保存
      this.seaGeoBase = pos.array.slice();
    }

    // 山の選択マーカー (山頂の旗) — 手動地形のみ
    if (state.mode === 'onshore' && terrain.kind === 'hills') {
      for (let i = 0; i < state.hills.length; i++) {
        const hill = state.hills[i];
        const g = new THREE.Group();
        const poleH = 60;
        const pole = new THREE.Mesh(
          new THREE.CylinderGeometry(3, 3, poleH),
          new THREE.MeshLambertMaterial({ color: 0x884422 }));
        pole.position.y = poleH / 2;
        const flag = new THREE.Mesh(
          new THREE.ConeGeometry(18, 26, 4),
          new THREE.MeshLambertMaterial({ color: 0xff5533 }));
        flag.position.y = poleH + 10;
        g.add(pole); g.add(flag);
        g.position.set(hill.x, hill.height, hill.z);
        g.userData.hillIndex = i;
        this.scene.add(g);
        this.hillMarkers.push(g);
      }
    }

    this.buildContours(state);
  },

  // ============ 等高線 (マーチングスクエア法, 間隔は最高標高に応じて自動) ============
  buildContours(state) {
    if (this.contourGroup) {
      this.scene.remove(this.contourGroup);
      this.contourGroup.children.forEach(c => c.geometry.dispose());
      this.contourGroup = null;
    }
    const terrain = stateTerrain(state);
    if (state.mode !== 'onshore' || terrain.kind === 'flat') return;
    if (terrain.kind === 'hills' && !terrain.hills.length) return;

    const N = 150, D = this.domain, h = D / N, x0 = -D / 2;
    // 高さグリッドを事前計算
    const grid = new Float32Array((N + 1) * (N + 1));
    let maxH = 0;
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        const v = terrainHeight(terrain, x0 + i * h, x0 + j * h);
        grid[j * (N + 1) + i] = v;
        if (v > maxH) maxH = v;
      }
    }
    if (maxH < 20) return;

    const minorPts = [], majorPts = [];
    // 標高差に応じて 25/50/100m 間隔、主曲線は5本毎
    const interval = maxH > 1200 ? 100 : (maxH > 400 ? 50 : 25);
    const majorEvery = interval * 5;
    // エッジ上の交点を線形補間 (エッジ番号: 0=下, 1=右, 2=上, 3=左)
    const edgePoint = (edge, i, j, L, v00, v10, v11, v01) => {
      let t, x, z;
      switch (edge) {
        case 0: t = (L - v00) / (v10 - v00); x = x0 + (i + t) * h; z = x0 + j * h; break;
        case 1: t = (L - v10) / (v11 - v10); x = x0 + (i + 1) * h; z = x0 + (j + t) * h; break;
        case 2: t = (L - v01) / (v11 - v01); x = x0 + (i + t) * h; z = x0 + (j + 1) * h; break;
        default: t = (L - v00) / (v01 - v00); x = x0 + i * h; z = x0 + (j + t) * h; break;
      }
      return [x, L + 4, z]; // 地形とのZファイト回避で+4m
    };
    // ケース0..7のエッジ対 (8以上は補集合で同じ線)
    const TABLE = [null, [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[3, 2]]];

    for (let L = interval; L < maxH; L += interval) {
      const out = (L % majorEvery === 0) ? majorPts : minorPts;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const v00 = grid[j * (N + 1) + i],       v10 = grid[j * (N + 1) + i + 1];
          const v01 = grid[(j + 1) * (N + 1) + i], v11 = grid[(j + 1) * (N + 1) + i + 1];
          let idx = (v00 > L ? 1 : 0) | (v10 > L ? 2 : 0) | (v11 > L ? 4 : 0) | (v01 > L ? 8 : 0);
          if (idx === 0 || idx === 15) continue;
          if (idx > 7) idx = 15 - idx;
          for (const [e1, e2] of TABLE[idx]) {
            out.push(...edgePoint(e1, i, j, L, v00, v10, v11, v01));
            out.push(...edgePoint(e2, i, j, L, v00, v10, v11, v01));
          }
        }
      }
    }

    this.contourGroup = new THREE.Group();
    const mkLines = (pts, color, opacity) => {
      if (!pts.length) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pts), 3));
      const lines = new THREE.LineSegments(geo,
        new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
      this.contourGroup.add(lines);
    };
    mkLines(minorPts, 0x4a3520, 0.45);  // 計曲線 100m毎
    mkLines(majorPts, 0x1a0f05, 0.85);  // 主曲線 500m毎
    this.contourGroup.visible = this.showContours;
    this.scene.add(this.contourGroup);
  },

  setShowContours(v) {
    this.showContours = v;
    if (this.contourGroup) this.contourGroup.visible = v;
  },

  // 地面の頂点色: 通常(標高/海) or 風速ヒートマップ
  paintGround(geo, state) {
    const pos = geo.attributes.position;
    const col = geo.attributes.color;
    const heat = this.colorMode === 'heat' && this.env && this.farmResult;
    const tmp = new THREE.Color();
    const hubH = (state.turbines[0] ? state.turbines[0].model.hubHeight
                 : (state.mode === 'offshore' ? 150 : 110));
    const maxH = Math.max(this.terrainMaxH || 1, 1);

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      if (heat) {
        const f = windFactorAt(x, z, hubH, this.env, this.farmResult);
        // 倍率 0.5..1.3 → 青(遅い)〜赤(速い)
        const t = Math.min(1, Math.max(0, (f - 0.5) / 0.8));
        tmp.setHSL(0.66 * (1 - t), 0.85, 0.45);
      } else if (state.mode === 'offshore') {
        tmp.setHSL(0.58, 0.65, 0.32 + 0.05 * Math.sin(x * 0.002 + z * 0.003));
      } else {
        // 標高: 緑 → 茶 → 岩肌 (白飛びしないよう明度を抑える)
        const t = Math.min(1, y / Math.max(maxH, 1));
        if (t < 0.5) tmp.setHSL(0.30 - 0.12 * (t / 0.5), 0.40, 0.26 + 0.06 * (t / 0.5));
        else if (t < 0.85) tmp.setHSL(0.10, 0.30, 0.30 + 0.10 * (t - 0.5) / 0.35);
        else tmp.setHSL(0.10, 0.12, 0.42 + 0.10 * (t - 0.85) / 0.15);
      }
      col.setXYZ(i, tmp.r, tmp.g, tmp.b);
    }
    col.needsUpdate = true;
  },

  // ================= 風車 =================
  rebuildTurbines(state) {
    this.state = state;
    this.turbineGroups.forEach(g => this.scene.remove(g));
    this.wakeMeshes.forEach(m => this.scene.remove(m));
    this.labelSprites.forEach(s => this.scene.remove(s));
    this.turbineGroups = []; this.wakeMeshes = []; this.labelSprites = [];

    const terrain = stateTerrain(state);
    state.turbines.forEach((t, i) => {
      const model = t.model;
      const g = this.buildTurbineMesh(model, PCS_COLORS[i % PCS_COLORS.length]);
      const elev = terrainHeight(terrain, t.x, t.z);
      g.position.set(t.x, elev, t.z);
      g.userData.turbineIndex = i;
      this.scene.add(g);
      this.turbineGroups.push(g);

      // ウェイクコーン (向き・大きさは updateSimVisuals で設定)
      const wake = new THREE.Mesh(
        new THREE.ConeGeometry(1, 1, 24, 1, true),
        new THREE.MeshBasicMaterial({ color: 0x2266ff, transparent: true, opacity: 0.13,
          side: THREE.DoubleSide, depthWrite: false }));
      wake.visible = false;
      this.scene.add(wake);
      this.wakeMeshes.push(wake);

      // ラベルスプライト
      const spr = this.makeLabel(`T${i + 1}`, PCS_COLORS[i % PCS_COLORS.length]);
      spr.position.set(t.x, elev + model.hubHeight + model.rotorDiameter * 0.62, t.z);
      this.scene.add(spr);
      this.labelSprites.push(spr);
    });
  },

  buildTurbineMesh(model, colorHex) {
    const g = new THREE.Group();
    const hub = model.hubHeight, R = model.rotorDiameter / 2;
    const white = new THREE.MeshLambertMaterial({ color: 0xf4f4f4 });

    const tower = new THREE.Mesh(new THREE.CylinderGeometry(hub * 0.022, hub * 0.042, hub, 12), white);
    tower.position.y = hub / 2;
    g.add(tower);

    // ヨー回転するグループ (ナセル + ロータ)
    const yaw = new THREE.Group();
    yaw.position.y = hub;
    g.add(yaw);
    g.userData.yaw = yaw;

    const nacLen = R * 0.22;
    const nacelle = new THREE.Mesh(new THREE.BoxGeometry(nacLen, R * 0.09, R * 0.08), white);
    nacelle.position.z = -nacLen * 0.25; // ロータは-z側(風上)へ張り出す
    nacelle.rotation.y = Math.PI / 2;
    yaw.add(nacelle);

    const marker = new THREE.Mesh(new THREE.SphereGeometry(R * 0.045, 10, 10),
      new THREE.MeshLambertMaterial({ color: new THREE.Color(colorHex) }));
    marker.position.y = R * 0.075;
    yaw.add(marker);

    // ロータ (スピナ + ブレード3枚) — -z(風上)を向く
    const rotor = new THREE.Group();
    rotor.position.z = -nacLen * 0.75;
    yaw.add(rotor);
    yaw.userData.rotor = rotor;

    const spinner = new THREE.Mesh(new THREE.SphereGeometry(R * 0.05, 10, 10), white);
    rotor.add(spinner);
    for (let b = 0; b < 3; b++) {
      const blade = new THREE.Mesh(new THREE.BoxGeometry(R * 0.05, R, R * 0.012), white);
      blade.position.y = R / 2;
      const holder = new THREE.Group();
      holder.add(blade);
      holder.rotation.z = b * 2 * Math.PI / 3;
      rotor.add(holder);
    }

    // クリック当たり判定用の透明円柱 (タワーが細くて選択しづらい対策)
    const proxy = new THREE.Mesh(
      new THREE.CylinderGeometry(Math.max(25, R * 0.3), Math.max(25, R * 0.3), hub + R, 8),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
    proxy.position.y = (hub + R) / 2;
    g.add(proxy);
    return g;
  },

  makeLabel(text, colorHex) {
    const cv = document.createElement('canvas');
    cv.width = 256; cv.height = 96;
    const ctx = cv.getContext('2d');
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: new THREE.CanvasTexture(cv), depthTest: false }));
    spr.userData = { cv, ctx, colorHex, text };
    this.drawLabel(spr, text, '');
    spr.scale.set(340, 128, 1);
    return spr;
  },

  drawLabel(spr, line1, line2) {
    const { cv, ctx, colorHex } = spr.userData;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = 'rgba(20,28,40,0.75)';
    ctx.beginPath();
    ctx.roundRect(4, 4, cv.width - 8, cv.height - 8, 14);
    ctx.fill();
    ctx.fillStyle = colorHex;
    ctx.fillRect(12, 14, 14, cv.height - 28);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText(line1, 40, 44);
    ctx.font = '30px sans-serif';
    ctx.fillStyle = '#cfe8ff';
    ctx.fillText(line2, 40, 82);
    spr.material.map.needsUpdate = true;
  },

  // ================= シミュレーション結果の反映 =================
  updateSimVisuals(farmResult, env, state) {
    this.farmResult = farmResult; this.env = env; this.state = state;
    const flow = windFlowVector(env.dirDeg);
    const yawAngle = Math.atan2(flow.fx, flow.fz); // ロータ(ローカル-z)を風上に向ける

    farmResult.turbines.forEach(ts => {
      const i = ts.idx;
      const g = this.turbineGroups[i];
      if (!g) return;
      g.position.y = ts.elev;
      g.userData.yaw.rotation.y = yawAngle;
      g.userData.rpm = ts.rpm;

      // ラベル: 出力と実効風速
      const spr = this.labelSprites[i];
      if (spr) {
        spr.position.set(ts.t.x, ts.elev + ts.model.hubHeight + ts.model.rotorDiameter * 0.62, ts.t.z);
        this.drawLabel(spr, `T${i + 1}  ${(ts.powerKw / 1000).toFixed(2)} MW`,
          `${ts.uEff.toFixed(1)} m/s${ts.deficit > 0.005 ? '  (-' + (ts.deficit * 100).toFixed(0) + '%)' : ''}`);
      }

      // ウェイクコーン
      const wake = this.wakeMeshes[i];
      if (wake) {
        const ct = turbineCt(ts.model, ts.uEff);
        if (this.showWake && ct > 0.05) {
          const r0 = ts.model.rotorDiameter / 2;
          const L = ts.model.rotorDiameter * 10;
          const rEnd = r0 + env.wakeK * L;
          // Cone: 先端が+y → 開口をr、軸を流れ方向に
          wake.geometry.dispose();
          wake.geometry = new THREE.CylinderGeometry(rEnd, r0, L, 24, 1, true);
          const hubY = ts.elev + ts.model.hubHeight;
          const cx = ts.t.x + flow.fx * L / 2, cz = ts.t.z + flow.fz * L / 2;
          wake.position.set(cx, hubY, cz);
          wake.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0),
            new THREE.Vector3(flow.fx, 0, flow.fz));
          const strength = (1 - Math.sqrt(1 - Math.min(0.999, ct)));
          wake.material.opacity = 0.05 + 0.25 * strength;
          wake.visible = true;
        } else wake.visible = false;
      }
    });

    if (this.groundMesh) this.paintGround(this.groundMesh.geometry, state);
    this.rebuildParticlesIfNeeded();
  },

  setColorMode(m) {
    this.colorMode = m;
    if (this.groundMesh && this.state) this.paintGround(this.groundMesh.geometry, this.state);
  },
  setShowWake(v) { this.showWake = v; if (this.farmResult) this.updateSimVisuals(this.farmResult, this.env, this.state); },
  setShowParticles(v) {
    this.showParticles = v;
    if (this.particles) this.particles.visible = v;
  },

  // ================= 風の粒子 =================
  rebuildParticlesIfNeeded() {
    if (this.particles) return;
    const N = 1600;
    const geo = new THREE.BufferGeometry();
    const posArr = new Float32Array(N * 3);
    geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
    const mat = new THREE.PointsMaterial({ color: 0xdff2ff, size: 14,
      transparent: true, opacity: 0.75, sizeAttenuation: true, depthWrite: false });
    this.particles = new THREE.Points(geo, mat);
    this.particles.frustumCulled = false;
    this.scene.add(this.particles);
    this.particleData = new Array(N).fill(0).map(() => this.spawnParticle(true));
    this.particles.visible = this.showParticles;
  },

  spawnParticle(anywhere) {
    const D = this.domain;
    const flow = this.env ? windFlowVector(this.env.dirDeg) : { fx: 0, fz: 1 };
    let x, z;
    if (anywhere) {
      x = (Math.random() - 0.5) * D;
      z = (Math.random() - 0.5) * D;
    } else {
      // 風上端に生成
      const lat = (Math.random() - 0.5) * D;
      const upDist = D * 0.5;
      x = -flow.fx * upDist + (-flow.fz) * lat;
      z = -flow.fz * upDist + (flow.fx) * lat;
    }
    const hMax = this.state && this.state.mode === 'onshore'
      ? Math.max(500, (this.terrainMaxH || 0) * 0.5 + 150) : 320;
    return { x, z, h: 25 + Math.random() * hMax };
  },

  updateParticles(dt) {
    if (!this.particles || !this.env || !this.farmResult || !this.particles.visible) return;
    const pos = this.particles.geometry.attributes.position;
    const flow = windFlowVector(this.env.dirDeg);
    const terrain = stateTerrain(this.state);
    const U = this.env.uHubRef;
    const speedScale = 14; // 見た目の移動速度倍率
    const D = this.domain;
    for (let i = 0; i < this.particleData.length; i++) {
      const p = this.particleData[i];
      const f = windFactorAt(p.x, p.z, p.h, this.env, this.farmResult);
      const sp = U * f * speedScale * dt;
      p.x += flow.fx * sp;
      p.z += flow.fz * sp;
      if (Math.abs(p.x) > D * 0.52 || Math.abs(p.z) > D * 0.52) {
        Object.assign(p, this.spawnParticle(false));
      }
      const gy = terrainHeight(terrain, p.x, p.z);
      pos.setXYZ(i, p.x, gy + p.h, p.z);
    }
    pos.needsUpdate = true;
  },

  // ================= 毎フレーム =================
  tick(dt) {
    this.elapsed += dt;
    // ロータ回転
    for (const g of this.turbineGroups) {
      const rotor = g.userData.yaw && g.userData.yaw.userData.rotor;
      if (rotor) rotor.rotation.z += (g.userData.rpm || 0) / 60 * 2 * Math.PI * dt;
    }
    // 海面の波
    if (this.state && this.state.mode === 'offshore' && this.groundMesh && this.seaGeoBase) {
      const pos = this.groundMesh.geometry.attributes.position;
      const t = this.elapsed;
      for (let i = 0; i < pos.count; i += 1) {
        const x = this.seaGeoBase[i * 3], z = this.seaGeoBase[i * 3 + 2];
        pos.setY(i, 6 * Math.sin(x * 0.004 + t * 1.2) + 4 * Math.sin(z * 0.006 + t * 0.8));
      }
      pos.needsUpdate = true;
    }
    this.updateParticles(dt);
    if (this.renderer) this.renderer.render(this.scene, this.camera);
  },

  // ================= 入力 =================
  updatePointer(e) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    // 描画停止中(非表示タブ等)でも正しい行列で判定できるよう強制更新
    this.camera.updateMatrixWorld();
    this.scene.updateMatrixWorld();
    this.raycaster.setFromCamera(this.pointer, this.camera);
  },

  groundHit() {
    if (!this.groundMesh) return null;
    const hits = this.raycaster.intersectObject(this.groundMesh);
    return hits.length ? hits[0].point : null;
  },

  onPointerDown(e) {
    if (this.interactionMode === 'orbit') return;
    this.updatePointer(e);
    const mode = this.interactionMode;

    if (mode === 'addTurbine' || mode === 'addHill') {
      const p = this.groundHit();
      if (p && this.callbacks.onGroundClick) this.callbacks.onGroundClick(mode, p.x, p.z);
      return;
    }
    if (mode === 'select') {
      // 風車を優先して選択
      const hitT = this.raycaster.intersectObjects(this.turbineGroups, true);
      if (hitT.length) {
        let o = hitT[0].object;
        while (o && o.userData.turbineIndex === undefined) o = o.parent;
        if (o) {
          this.dragging = { kind: 'turbine', index: o.userData.turbineIndex };
          if (this.callbacks.onSelect) this.callbacks.onSelect('turbine', o.userData.turbineIndex);
          return;
        }
      }
      // 山マーカー or 地面クリックで近傍の山 (手動地形のみ)
      const p = this.groundHit();
      if (p && this.state && this.state.mode === 'onshore' && !this.state.terrainGrid) {
        let best = -1, bestD = Infinity;
        this.state.hills.forEach((h, i) => {
          const d = Math.hypot(p.x - h.x, p.z - h.z);
          if (d < h.sigma * 1.6 && d < bestD) { best = i; bestD = d; }
        });
        if (best >= 0) {
          this.dragging = { kind: 'hill', index: best };
          if (this.callbacks.onSelect) this.callbacks.onSelect('hill', best);
          return;
        }
      }
      if (this.callbacks.onSelect) this.callbacks.onSelect(null, -1);
    }
  },

  onPointerMove(e) {
    if (!this.dragging) return;
    this.updatePointer(e);
    // ドラッグはy=0平面との交点で追従 (山地形でも安定)
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const pt = new THREE.Vector3();
    if (this.raycaster.ray.intersectPlane(plane, pt) && this.callbacks.onDrag) {
      this.callbacks.onDrag(this.dragging.kind, this.dragging.index, pt.x, pt.z);
    }
  },

  onPointerUp() {
    if (this.dragging && this.callbacks.onDragEnd) {
      this.callbacks.onDragEnd(this.dragging.kind, this.dragging.index);
    }
    this.dragging = null;
  }
};
