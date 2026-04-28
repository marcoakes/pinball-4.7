// Pinball -- from-scratch 2D physics, capsule/segment collision, vanilla JS.
// Approach synthesised from Matthias Mueller's segment/capsule pinball model,
// Erin Catto's CCD talk (substepping + velocity cap + thickened geometry),
// and Visual Pinball Engine flipper feel parameters.

(() => {
  'use strict';

  // ============================================================
  //  Constants
  // ============================================================
  const W = 500, H = 780;

  const SUBSTEPS = 8;                 // CCD via substepping
  const GRAVITY = 1100;               // px/s^2 down the playfield
  const BALL_R = 10;
  const MAX_BALL_SPEED = 1450;        // velocity cap (anti-tunnel)
  const BALL_DAMPING = 0.4;           // mild rolling friction (per second)

  const WALL_T = 5;                   // wall capsule radius
  const WALL_RESTITUTION = 0.55;

  // Flipper params -- VPE-inspired (mid-90s era values, lightly retuned)
  const F_LEN = 78;
  const F_RAD = 8;
  const F_PRESS_TORQUE = 9000;        // strong solenoid
  const F_RETURN_TORQUE = 1100;       // weak return spring (~1/8 of press)
  const F_DAMPING = 9;
  const F_RESTITUTION = 0.55;
  const F_REST_L = Math.PI / 6;       // 30 deg below horizontal, pointing right
  const F_UP_L   = -Math.PI / 6;      // 30 deg above horizontal
  const F_REST_R = Math.PI - Math.PI / 6;
  const F_UP_R   = Math.PI + Math.PI / 6;

  const BUMPER_R = 18;
  const BUMPER_KICK = 620;
  const BUMPER_RESTITUTION = 0.95;

  const SLING_KICK = 720;
  const SLING_RESTITUTION = 0.5;

  const PLUNGER_FIRE_VEL = 1400;
  const PLUNGER_CHARGE_RATE = 1.1;    // 1.0 = fully charged in ~0.9 s

  const MODE_DURATION = 15;           // seconds for 2X mode
  const HI_KEY = 'pinball-4-7-hi';

  // ============================================================
  //  Vec2 + segment helpers
  // ============================================================
  const v = (x, y) => ({ x, y });
  const vAdd = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
  const vSub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
  const vMul = (a, s) => ({ x: a.x * s, y: a.y * s });
  const vDot = (a, b) => a.x * b.x + a.y * b.y;
  const vLen = a => Math.hypot(a.x, a.y);
  const vNorm = a => { const L = vLen(a); return L > 1e-9 ? { x: a.x / L, y: a.y / L } : { x: 0, y: 0 }; };

  function closestOnSeg(p, a, b) {
    const abx = b.x - a.x, aby = b.y - a.y;
    const ab2 = abx * abx + aby * aby;
    if (ab2 < 1e-9) return { x: a.x, y: a.y };
    let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / ab2;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return { x: a.x + abx * t, y: a.y + aby * t };
  }

  function clampSpeed(vec) {
    const s = Math.hypot(vec.x, vec.y);
    if (s > MAX_BALL_SPEED) {
      const k = MAX_BALL_SPEED / s;
      vec.x *= k; vec.y *= k;
    }
    return vec;
  }

  // ============================================================
  //  Audio
  // ============================================================
  let actx = null;
  function ensureAudio() {
    if (!actx) {
      try { actx = new (window.AudioContext || window.webkitAudioContext)(); }
      catch (_) { actx = null; }
    }
    if (actx && actx.state === 'suspended') actx.resume();
  }
  function tone(f, dur, type = 'square', vol = 0.05) {
    if (!actx) return;
    const t = actx.currentTime;
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    g.gain.setValueAtTime(vol, t);
    o.connect(g); g.connect(actx.destination);
    o.start(t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.stop(t + dur + 0.02);
  }
  function chord(notes, dur = 0.18, type = 'square') {
    notes.forEach((n, i) => setTimeout(() => tone(n, dur, type, 0.05), i * 80));
  }

  // ============================================================
  //  Game state
  // ============================================================
  const ST = { TITLE: 0, READY: 1, PLAY: 2, DRAIN: 3, OVER: 4 };
  let state = ST.TITLE;
  let score = 0;
  let highScore = parseInt(localStorage.getItem(HI_KEY) || '0', 10) || 0;
  let ballNum = 1;
  let modeTimer = 0;
  let scoreMul = 1;
  let modeName = '';
  let drainTimer = 0;
  let messages = [];
  let plungerCharge = 0;
  let nudgeArmed = true;
  let nudgeImpulse = v(0, 0);
  let bankCompletions = 0;

  const ball = { p: v(475, 700), v: v(0, 0), r: BALL_R, alive: false };

  // Walls (each is a capsule between two points)
  const walls = [];
  const flippers = [];
  const bumpers = [];
  const slings = [];
  let drops = [];
  const sensors = [];

  function pushWall(ax, ay, bx, by, opts = {}) {
    walls.push({
      a: v(ax, ay), b: v(bx, by),
      t: opts.t ?? WALL_T,
      restitution: opts.r ?? WALL_RESTITUTION,
      color: opts.color || '#9ec5ff',
    });
  }

  // ============================================================
  //  Build playfield
  // ============================================================
  function buildLayout() {
    walls.length = 0;
    bumpers.length = 0;
    slings.length = 0;
    flippers.length = 0;
    sensors.length = 0;
    drops = [];

    // ---------- Outer top arc (left -> right, into the angled plunger-lane top) ----------
    // The last segment is angled (440,80 -> 490,110): a launched ball hits it
    // and is deflected into the playfield (lateral component, not straight-down bounce).
    const arc = [
      [40, 200], [40, 130], [55, 80], [90, 45],
      [140, 25], [240, 18], [350, 25], [410, 50],
      [440, 80], [490, 110],
    ];
    for (let i = 0; i < arc.length - 1; i++) {
      pushWall(arc[i][0], arc[i][1], arc[i + 1][0], arc[i + 1][1]);
    }

    // ---------- Plunger lane ----------
    pushWall(490, 110, 490, 720);                // outer right
    pushWall(490, 720, 460, 720);                // bottom
    pushWall(460, 720, 460, 95);                 // separator (joins angled top)

    // ---------- Left side ----------
    pushWall(40, 200, 40, 600);                  // outer left vertical
    pushWall(40, 600, 130, 720);                 // outlane outer angle
    // Outlane/inlane divider -- meets outlane angle endpoint (130,720)
    pushWall(60, 540, 130, 720, { color: '#7da8e8' });

    // ---------- Right side ----------
    pushWall(370, 720, 460, 600);                // outlane outer angle (right)
    // Right outlane/inlane divider -- meets outlane angle endpoint (370,720)
    pushWall(440, 540, 370, 720, { color: '#7da8e8' });

    // ---------- Left orbit / ramp inner wall ----------
    // Forms a lane on the left from y=540 (entry) up to y=200 (exit at top arc).
    pushWall(95, 540, 95, 200, { color: '#6cd6e0' });

    // ---------- Bumpers ----------
    bumpers.push({ p: v(160, 220), r: BUMPER_R, color: '#ff5b8a' });
    bumpers.push({ p: v(310, 220), r: BUMPER_R, color: '#ff5b8a' });
    bumpers.push({ p: v(235, 290), r: BUMPER_R, color: '#ffaa3c' });

    // ---------- Slingshots ----------
    // Triangle kicker pads above each flipper. All edges kick.
    slings.push({
      a: v(108, 540), b: v(108, 605), c: v(168, 572), color: '#ffd84a',
    });
    slings.push({
      a: v(392, 540), b: v(392, 605), c: v(332, 572), color: '#ffd84a',
    });

    // ---------- Drop targets (3) ----------
    for (let i = 0; i < 3; i++) {
      const x = 175 + i * 50;
      drops.push({
        a: v(x - 20, 380), b: v(x + 20, 380),
        down: false, t: 5, color: '#7eff7e',
      });
    }

    // ---------- Flippers ----------
    flippers.push({
      pivot: v(160, 700),
      length: F_LEN, radius: F_RAD,
      restAngle: F_REST_L, upAngle: F_UP_L,
      angle: F_REST_L, angVel: 0,
      pressed: false, side: 'L',
      color: '#67c9ff',
    });
    flippers.push({
      pivot: v(340, 700),
      length: F_LEN, radius: F_RAD,
      restAngle: F_REST_R, upAngle: F_UP_R,
      angle: F_REST_R, angVel: 0,
      pressed: false, side: 'R',
      color: '#67c9ff',
    });

    // ---------- Sensors ----------
    sensors.push({ kind: 'orbit', x: 50, y: 280, w: 45, h: 30, cd: 0 });
  }

  // ============================================================
  //  Reset / lifecycle
  // ============================================================
  function loadBall() {
    ball.p = v(475, 690);
    ball.v = v(0, 0);
    ball.alive = true;
    plungerCharge = 0;
  }

  function startGame() {
    score = 0;
    ballNum = 1;
    modeTimer = 0;
    scoreMul = 1;
    modeName = '';
    bankCompletions = 0;
    messages = [];
    buildLayout();
    loadBall();
    state = ST.READY;
  }

  function nextBall() {
    ballNum++;
    if (ballNum > 3) {
      state = ST.OVER;
      if (score > highScore) {
        highScore = score;
        try { localStorage.setItem(HI_KEY, String(highScore)); } catch (_) {}
      }
      return;
    }
    loadBall();
    state = ST.READY;
  }

  function addScore(pts) { score += pts * scoreMul; }
  function flash(text, life = 1.4) { messages.push({ text, life, max: life }); }

  function startMode() {
    modeName = '2X SCORING';
    scoreMul = 2;
    modeTimer = MODE_DURATION;
    flash('2X  SCORING  STARTED');
    chord([440, 660, 880]);
  }
  function endMode() {
    modeName = '';
    scoreMul = 1;
    modeTimer = 0;
    flash('MODE  END');
  }

  // ============================================================
  //  Input
  // ============================================================
  const keys = {};
  const TRAP = new Set([
    'Space', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
    'KeyZ', 'Slash', 'ShiftLeft', 'ShiftRight', 'KeyR', 'Enter',
  ]);

  addEventListener('keydown', (e) => {
    if (TRAP.has(e.code)) e.preventDefault();
    if (e.repeat) return;
    keys[e.code] = true;

    if (state === ST.TITLE && (e.code === 'Space' || e.code === 'Enter')) {
      ensureAudio();
      startGame();
      return;
    }
    if (state === ST.OVER && (e.code === 'KeyR' || e.code === 'Space' || e.code === 'Enter')) {
      ensureAudio();
      startGame();
      return;
    }
    // Nudge: small one-shot impulse, re-armed on release
    if ((e.code === 'ShiftLeft' || e.code === 'ShiftRight') && state === ST.PLAY && nudgeArmed) {
      nudgeImpulse.x += (Math.random() - 0.5) * 220;
      nudgeImpulse.y -= 90;
      nudgeArmed = false;
      tone(140, 0.05, 'square', 0.04);
    }
  });

  addEventListener('keyup', (e) => {
    keys[e.code] = false;
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') nudgeArmed = true;

    // Plunger fire on release of charge key, only while ball is in plunger lane
    if ((e.code === 'Space' || e.code === 'ArrowDown') && plungerCharge > 0) {
      const inLane = ball.alive && ball.p.x > 460 && ball.p.y > 560;
      if (inLane) {
        ball.v.y = -PLUNGER_FIRE_VEL * plungerCharge;
        ball.v.x = 0;
        if (state === ST.READY) state = ST.PLAY;
        tone(220 + plungerCharge * 200, 0.18, 'sawtooth', 0.07);
      }
      plungerCharge = 0;
    }
  });

  // ============================================================
  //  Collision routines
  // ============================================================
  function reflectBall(n, restitution) {
    const vn = vDot(ball.v, n);
    if (vn >= 0) return;
    ball.v.x -= n.x * (1 + restitution) * vn;
    ball.v.y -= n.y * (1 + restitution) * vn;
  }

  function pushOut(c, n, minD, dist) {
    const k = (minD - dist) + 0.05;
    ball.p.x = c.x + n.x * minD + n.x * 0.05;
    ball.p.y = c.y + n.y * minD + n.y * 0.05;
  }

  function ballVsSegment(seg) {
    const c = closestOnSeg(ball.p, seg.a, seg.b);
    const dx = ball.p.x - c.x, dy = ball.p.y - c.y;
    const dist = Math.hypot(dx, dy);
    const minD = ball.r + seg.t;
    if (dist >= minD) return false;
    let n;
    if (dist < 1e-6) {
      // ball center coincides with segment -- pick a perpendicular
      const ab = vSub(seg.b, seg.a);
      n = vNorm({ x: -ab.y, y: ab.x });
    } else {
      n = { x: dx / dist, y: dy / dist };
    }
    pushOut(c, n, minD, dist);
    reflectBall(n, seg.restitution);
    return true;
  }

  function ballVsBumper(b) {
    const dx = ball.p.x - b.p.x, dy = ball.p.y - b.p.y;
    const dist = Math.hypot(dx, dy);
    const minD = ball.r + b.r;
    if (dist >= minD) return false;
    const n = dist < 1e-6 ? { x: 0, y: -1 } : { x: dx / dist, y: dy / dist };
    pushOut(b.p, n, minD, dist);
    reflectBall(n, BUMPER_RESTITUTION);
    // Bounded kick on top of reflection
    ball.v.x += n.x * BUMPER_KICK;
    ball.v.y += n.y * BUMPER_KICK;
    clampSpeed(ball.v);
    addScore(100);
    flash('+' + (100 * scoreMul));
    tone(880, 0.05, 'square', 0.06);
    b.flash = 0.15;
    return true;
  }

  function ballVsSling(s) {
    // All three edges kick -- the slingshot is a small kicker pad.
    const edges = [
      [s.a, s.b], [s.b, s.c], [s.c, s.a],
    ];
    for (const [ea, eb] of edges) {
      const c = closestOnSeg(ball.p, ea, eb);
      const dx = ball.p.x - c.x, dy = ball.p.y - c.y;
      const dist = Math.hypot(dx, dy);
      const minD = ball.r + 4;
      if (dist >= minD) continue;
      const n = dist < 1e-6 ? { x: 0, y: -1 } : { x: dx / dist, y: dy / dist };
      pushOut(c, n, minD, dist);
      reflectBall(n, SLING_RESTITUTION);
      ball.v.x += n.x * SLING_KICK;
      ball.v.y += n.y * SLING_KICK;
      clampSpeed(ball.v);
      addScore(50);
      flash('+' + (50 * scoreMul));
      tone(660, 0.05, 'square', 0.06);
      s.flash = 0.12;
      return true;
    }
    return false;
  }

  function ballVsDrops() {
    for (const d of drops) {
      if (d.down) continue;
      const c = closestOnSeg(ball.p, d.a, d.b);
      const dx = ball.p.x - c.x, dy = ball.p.y - c.y;
      const dist = Math.hypot(dx, dy);
      const minD = ball.r + d.t;
      if (dist >= minD) continue;
      const n = dist < 1e-6 ? { x: 0, y: -1 } : { x: dx / dist, y: dy / dist };
      pushOut(c, n, minD, dist);
      reflectBall(n, 0.4);
      d.down = true;
      addScore(500);
      flash('TARGET  +' + (500 * scoreMul));
      tone(1200, 0.07, 'square', 0.05);
      if (drops.every(x => x.down)) {
        for (const x of drops) x.down = false;
        bankCompletions++;
        addScore(5000);
        flash('BANK  CLEARED  +' + (5000 * scoreMul));
        startMode();
      }
      return true;
    }
    return false;
  }

  function ballVsFlipper(f) {
    const tip = {
      x: f.pivot.x + Math.cos(f.angle) * f.length,
      y: f.pivot.y + Math.sin(f.angle) * f.length,
    };
    const c = closestOnSeg(ball.p, f.pivot, tip);
    const dx = ball.p.x - c.x, dy = ball.p.y - c.y;
    const dist = Math.hypot(dx, dy);
    const minD = ball.r + f.radius;
    if (dist >= minD) return false;
    const n = dist < 1e-6 ? { x: 0, y: -1 } : { x: dx / dist, y: dy / dist };
    pushOut(c, n, minD, dist);
    // Tangential velocity at contact point on the rotating flipper.
    // 2D cross: omega x r = (-w*ry, w*rx). With y-down, positive angle is
    // clockwise-on-screen, so this formula gives the correct contact velocity.
    const rx = c.x - f.pivot.x, ry = c.y - f.pivot.y;
    const vc = { x: -f.angVel * ry, y: f.angVel * rx };
    const vRel = { x: ball.v.x - vc.x, y: ball.v.y - vc.y };
    const vn = vRel.x * n.x + vRel.y * n.y;
    if (vn < 0) {
      const k = (1 + F_RESTITUTION) * vn;
      vRel.x -= n.x * k; vRel.y -= n.y * k;
      ball.v.x = vRel.x + vc.x;
      ball.v.y = vRel.y + vc.y;
      clampSpeed(ball.v);
      if (Math.abs(f.angVel) > 8) tone(330, 0.04, 'square', 0.04);
    }
    return true;
  }

  function updateFlipper(f, dt) {
    const dir = Math.sign(f.upAngle - f.restAngle);
    const press = (f.side === 'L' && (keys['KeyZ'] || keys['ArrowLeft'])) ||
                  (f.side === 'R' && (keys['Slash'] || keys['ArrowRight']));
    f.pressed = !!press;
    const torque = press ? dir * F_PRESS_TORQUE : -dir * F_RETURN_TORQUE;
    f.angVel += torque * dt;
    f.angVel *= Math.exp(-F_DAMPING * dt);
    f.angle += f.angVel * dt;
    const lo = Math.min(f.restAngle, f.upAngle);
    const hi = Math.max(f.restAngle, f.upAngle);
    if (f.angle > hi) {
      f.angle = hi;
      // hard angular stop -- absorb energy at end-of-stroke
      if (f.angVel > 0) f.angVel *= -0.05;
    }
    if (f.angle < lo) {
      f.angle = lo;
      if (f.angVel < 0) f.angVel *= -0.05;
    }
  }

  // ============================================================
  //  Sub-step physics
  // ============================================================
  function applyNudge() {
    if (nudgeImpulse.x !== 0 || nudgeImpulse.y !== 0) {
      ball.v.x += nudgeImpulse.x;
      ball.v.y += nudgeImpulse.y;
      nudgeImpulse.x = 0; nudgeImpulse.y = 0;
      clampSpeed(ball.v);
    }
  }

  function physicsStep(dt) {
    if (!ball.alive) return;

    // Plunger lane gravity is reduced while ball rests on plunger, so the
    // floor wall's restitution doesn't cause it to jitter while charging.
    const inLane = ball.p.x > 460 && ball.p.y > 600;
    const grav = (plungerCharge > 0 && inLane) ? GRAVITY * 0.05 : GRAVITY;
    ball.v.y += grav * dt;
    const damp = Math.exp(-BALL_DAMPING * dt);
    ball.v.x *= damp; ball.v.y *= damp;
    clampSpeed(ball.v);
    ball.p.x += ball.v.x * dt;
    ball.p.y += ball.v.y * dt;

    // Resolve collisions: walls -> bumpers -> slings -> drops -> flippers.
    // Order matters for stability; multiple passes handle corner cases.
    for (let pass = 0; pass < 2; pass++) {
      let any = false;
      for (const w of walls) any = ballVsSegment(w) || any;
      for (const b of bumpers) any = ballVsBumper(b) || any;
      for (const s of slings) any = ballVsSling(s) || any;
      any = ballVsDrops() || any;
      for (const f of flippers) any = ballVsFlipper(f) || any;
      if (!any) break;
    }

    // Drain detection: ball below the playfield in the main area.
    if (ball.p.y > 760) {
      ball.alive = false;
      state = ST.DRAIN;
      drainTimer = 1.4;
      tone(110, 0.5, 'sawtooth', 0.07);
    }
  }

  // ============================================================
  //  Game tick
  // ============================================================
  function update(dt) {
    if (state === ST.TITLE || state === ST.OVER) return;

    // Plunger charge while ball is in lane and key held
    const inLane = ball.alive && ball.p.x > 460 && ball.p.y > 560 &&
                   Math.hypot(ball.v.x, ball.v.y) < 30;
    if (inLane && (keys['Space'] || keys['ArrowDown'])) {
      plungerCharge = Math.min(1, plungerCharge + dt * PLUNGER_CHARGE_RATE);
    }

    if (state === ST.DRAIN) {
      drainTimer -= dt;
      if (drainTimer <= 0) nextBall();
      return;
    }

    if (modeTimer > 0) {
      modeTimer -= dt;
      if (modeTimer <= 0) endMode();
    }

    // Sensor checks (orbit lane scoring)
    for (const s of sensors) {
      if (s.cd > 0) s.cd -= dt;
      if (s.kind === 'orbit') {
        const inside = ball.alive &&
          ball.p.x > s.x && ball.p.x < s.x + s.w &&
          ball.p.y > s.y && ball.p.y < s.y + s.h;
        if (inside && ball.v.y < -120 && s.cd <= 0) {
          addScore(1000);
          flash('ORBIT  +' + (1000 * scoreMul));
          tone(700, 0.1, 'triangle', 0.06);
          s.cd = 1.5;
        }
      }
    }

    // Bumper/sling flash decay (visual)
    for (const b of bumpers) if (b.flash) b.flash = Math.max(0, b.flash - dt);
    for (const s of slings) if (s.flash) s.flash = Math.max(0, s.flash - dt);

    // Sub-step physics
    const sdt = dt / SUBSTEPS;
    for (let i = 0; i < SUBSTEPS; i++) {
      for (const f of flippers) updateFlipper(f, sdt);
      applyNudge();
      physicsStep(sdt);
      if (!ball.alive) break;
    }

    // Anti-stall: gentle randomisation if the ball is essentially still
    if (ball.alive && state === ST.PLAY && plungerCharge === 0) {
      const sp = Math.hypot(ball.v.x, ball.v.y);
      const inPlay = ball.p.x < 455 || ball.p.y < 560;
      if (inPlay && sp < 8) {
        if (!ball.stallT) ball.stallT = 0;
        ball.stallT += dt;
        if (ball.stallT > 3) {
          ball.v.x += (Math.random() - 0.5) * 60;
          ball.v.y += (Math.random() - 0.7) * 40;
          ball.stallT = 0;
        }
      } else {
        ball.stallT = 0;
      }
    }

    // Decay messages
    for (const m of messages) m.life -= dt;
    while (messages.length && messages[0].life <= 0) messages.shift();
    if (messages.length > 6) messages = messages.slice(messages.length - 6);
  }

  // ============================================================
  //  Render
  // ============================================================
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  canvas.focus();

  function drawCapsule(a, b, t, color) {
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineWidth = t * 2;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  function drawCircle(p, r, fill, stroke, lw = 2) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
  }

  function drawBackdrop() {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0e1430');
    g.addColorStop(0.5, '#080a1c');
    g.addColorStop(1, '#05060f');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    // faint center glow
    ctx.fillStyle = 'rgba(80,120,200,0.04)';
    ctx.fillRect(40, 80, 420, 640);
  }

  function drawWalls() {
    for (const w of walls) drawCapsule(w.a, w.b, w.t, w.color);
  }

  function drawBumpers() {
    for (const b of bumpers) {
      const f = b.flash || 0;
      drawCircle(b.p, b.r + f * 30, '#22102a', b.color, 2);
      drawCircle(b.p, b.r * 0.55, b.color, null);
      // little dot to show centre
      drawCircle(b.p, 2, '#fff', null);
    }
  }

  function drawSlings() {
    for (const s of slings) {
      const f = s.flash || 0;
      ctx.fillStyle = `rgba(255,216,74,${0.12 + f})`;
      ctx.beginPath();
      ctx.moveTo(s.a.x, s.a.y);
      ctx.lineTo(s.b.x, s.b.y);
      ctx.lineTo(s.c.x, s.c.y);
      ctx.closePath();
      ctx.fill();
      drawCapsule(s.a, s.b, 4, s.color);
      drawCapsule(s.b, s.c, 4, s.color);
      drawCapsule(s.c, s.a, 4, s.color);
    }
  }

  function drawDrops() {
    for (const d of drops) {
      if (d.down) {
        // Draw a faint outline for the slot when down
        drawCapsule(d.a, d.b, 2, 'rgba(126,255,126,0.18)');
      } else {
        drawCapsule(d.a, d.b, d.t, d.color);
      }
    }
  }

  function drawFlippers() {
    for (const f of flippers) {
      const tip = {
        x: f.pivot.x + Math.cos(f.angle) * f.length,
        y: f.pivot.y + Math.sin(f.angle) * f.length,
      };
      drawCapsule(f.pivot, tip, f.radius, f.color);
      drawCircle(f.pivot, 4, '#fff', null);
      drawCircle(tip, 2, '#fff', null);
    }
  }

  function drawBall() {
    if (!ball.alive) return;
    drawCircle(ball.p, ball.r, '#fff');
    drawCircle({ x: ball.p.x - 3, y: ball.p.y - 3 }, ball.r * 0.35, '#dde9ff');
  }

  function drawPlunger() {
    const baseY = 740;
    const topY = 700 + plungerCharge * 25;
    ctx.strokeStyle = '#bbb';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(475, baseY); ctx.lineTo(475, topY + 12); ctx.stroke();
    ctx.fillStyle = '#888';
    ctx.fillRect(465, topY, 20, 14);
    if (plungerCharge > 0) {
      ctx.fillStyle = `rgba(255, 180, 80, ${0.2 + plungerCharge * 0.6})`;
      ctx.fillRect(467, topY - 18, 16, 14);
    }
  }

  function drawSensors() {
    // (Hidden -- the orbit lane is implied by the inner wall)
  }

  function drawHud() {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 18px monospace';
    ctx.fillText('SCORE  ' + score.toLocaleString(), 12, 24);

    ctx.textAlign = 'right';
    ctx.fillText('BALL ' + Math.min(ballNum, 3) + '/3', W - 12, 24);

    ctx.textAlign = 'center';
    ctx.font = '11px monospace';
    ctx.fillStyle = '#7c8aa0';
    ctx.fillText('HI  ' + Math.max(highScore, score).toLocaleString(), W / 2, 18);

    if (modeTimer > 0) {
      const t = Math.max(0, modeTimer);
      ctx.font = 'bold 14px monospace';
      ctx.fillStyle = '#ffd84a';
      ctx.fillText(modeName + '   ' + t.toFixed(1) + 's', W / 2, 42);
      // bar
      ctx.fillStyle = 'rgba(255,216,74,0.25)';
      ctx.fillRect(W / 2 - 80, 48, 160, 4);
      ctx.fillStyle = '#ffd84a';
      ctx.fillRect(W / 2 - 80, 48, 160 * (t / MODE_DURATION), 4);
    }
  }

  function drawMessages() {
    ctx.font = 'bold 14px monospace';
    ctx.textAlign = 'center';
    let y = 470;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const a = Math.max(0, m.life / m.max);
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.fillText(m.text, W / 2, y);
      y += 18;
    }
  }

  function drawTitle() {
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.font = 'bold 64px monospace';
    ctx.fillText('PINBALL', W / 2, H / 2 - 110);
    ctx.font = '14px monospace';
    ctx.fillStyle = '#9ec5ff';
    ctx.fillText('claude opus 4.7', W / 2, H / 2 - 80);
    ctx.fillStyle = '#fff';
    ctx.font = '18px monospace';
    ctx.fillText('PRESS  SPACE  TO  START', W / 2, H / 2 - 30);
    ctx.font = '13px monospace';
    ctx.fillStyle = '#cdd';
    const lines = [
      ['Z  /  LEFT', 'left flipper'],
      ['/  /  RIGHT', 'right flipper'],
      ['SPACE  /  DOWN', 'plunger (hold to charge)'],
      ['SHIFT', 'nudge'],
      ['R', 'restart on game over'],
    ];
    let y = H / 2 + 10;
    for (const [k, d] of lines) {
      ctx.textAlign = 'right';
      ctx.fillStyle = '#9ec5ff';
      ctx.fillText(k, W / 2 - 12, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#cdd';
      ctx.fillText(d, W / 2 + 12, y);
      y += 22;
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#556';
    ctx.font = '10px monospace';
    ctx.fillText('clear the green drop-target bank for 2X scoring', W / 2, H - 32);
    ctx.fillText('shoot the left lane for orbit bonus', W / 2, H - 18);
  }

  function drawGameOver() {
    ctx.fillStyle = 'rgba(0,0,0,0.65)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.font = 'bold 46px monospace';
    ctx.fillText('GAME  OVER', W / 2, H / 2 - 50);
    ctx.font = '20px monospace';
    ctx.fillText('SCORE  ' + score.toLocaleString(), W / 2, H / 2);
    ctx.fillStyle = '#ffd84a';
    ctx.fillText('HI  ' + highScore.toLocaleString(), W / 2, H / 2 + 28);
    ctx.fillStyle = '#cdd';
    ctx.font = '14px monospace';
    ctx.fillText('PRESS  R  TO  PLAY  AGAIN', W / 2, H / 2 + 70);
  }

  function render() {
    drawBackdrop();
    drawWalls();
    drawDrops();
    drawSensors();
    drawSlings();
    drawBumpers();
    drawFlippers();
    drawPlunger();
    drawBall();
    drawHud();
    drawMessages();
    if (state === ST.TITLE) drawTitle();
    if (state === ST.OVER) drawGameOver();
  }

  // ============================================================
  //  Main loop
  // ============================================================
  buildLayout();
  let last = performance.now();
  function frame(t) {
    const dt = Math.min(0.033, (t - last) / 1000);
    last = t;
    update(dt);
    render();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
