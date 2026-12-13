/* Isometric pixel football. A five-a-side match runs fifteen seconds, always ends
   2-1 to the blue team, then the captain lifts a trophy. The stadium is painted
   once into a background canvas; the players, ball and confetti redraw on a second
   canvas on top. Both are upscaled with image-rendering: pixelated. */
(() => {
  const canvas = document.querySelector('canvas[data-pitch]');
  const bgCanvas = document.querySelector('canvas[data-pitch-bg]');
  if (!canvas || !bgCanvas) return;
  const ctx = canvas.getContext('2d');
  const bgx = bgCanvas.getContext('2d');
  const CW = canvas.width;
  const CH = canvas.height;
  const hud = {
    blue: document.querySelector('[data-score-blue]'),
    red: document.querySelector('[data-score-red]'),
    clock: document.querySelector('[data-pitch-clock]'),
    state: document.querySelector('[data-pitch-state]'),
  };
  if (!ctx) return;

  // ---------- projection ----------
  const PW = 40;              // pitch length, metres
  const PH = 26;              // pitch width
  const KX = 0.866;
  const KY = 0.5;
  const S = 7.6;              // pixels per metre
  const CX = CW / 2 - ((PW - PH) / 2) * KX * S;
  const CY = 44;
  const px = (x, y) => CX + (x - y) * KX * S;
  const py = (x, y, z = 0) => CY + (x + y) * KY * S - z * S;

  const C = {
    pitch0: '#328b4e', pitch1: '#2b7f46',
    line: 'rgba(240,246,234,.9)',
    board: '#0a0d12', boardWarm: '#c9a45c',
    blue: '#4a7ce8', blueDark: '#2a4d9e', blueDeep: '#182a54',
    red: '#d8474b', redDark: '#8f2a2f', redDeep: '#4d1719',
    skin: '#d8a67c', hair: '#241f1c', boot: '#f2efe6',
    gold: '#e9c86a', goldDeep: '#9a731c',
  };
  const CROWD = ['#d8c9a8', '#9fb4cc', '#c99a63', '#b06a5b', '#c8ccd2', '#6f88a8', '#a8837f', '#e6e1d4', '#7b6a92'];

  // deterministic noise so the crowd is identical on every load
  let seed = 20261213;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const pick = list => list[(rand() * list.length) | 0];

  // ---------- geometry helpers ----------
  const quad = (g, pts, fill) => {
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  };
  const wpoly = (g, pts, fill, z = 0) => quad(g, pts.map(([x, y]) => [px(x, y), py(x, y, z)]), fill);
  const wpolyZ = (g, pts, fill) => quad(g, pts.map(([x, y, z]) => [px(x, y), py(x, y, z)]), fill);
  const wline = (g, a, b, z = 0) => {
    g.beginPath();
    g.moveTo(px(a[0], a[1]), py(a[0], a[1], z));
    g.lineTo(px(b[0], b[1]), py(b[0], b[1], z));
    g.stroke();
  };
  const warc = (g, cx, cy, r, z = 0, steps = 48) => {
    g.beginPath();
    for (let i = 0; i <= steps; i += 1) {
      const a = (i / steps) * Math.PI * 2;
      const x = px(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      const y = py(cx + Math.cos(a) * r, cy + Math.sin(a) * r, z);
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  };

  // ---------- static scene ----------


  const ROWS = 7;             // terrace rows
  const ROW_D = 1.95;         // metres per row
  const ROW_H = 0.62;         // metres the terrace climbs per row

  /* One bank of terracing. axis: 'x' means the wall runs along y and steps in x. */
  /* One side of the bowl: raked seating, then a cantilever roof that covers the
     back half of it. Four of these, with different depths, describe the ground. */
  function stand(g, axis, dir, from, to, rows, roofed) {
    const total = rows || ROWS;
    const base = dir > 0 ? (axis === 'x' ? PW : PH) + 1.85 : -0.5;
    const order = [];
    for (let r = 0; r < total; r += 1) order.push(r);
    if (dir < 0) order.reverse();          // far banks are painted outside in
    const at = (o, a, z) => (axis === 'x' ? [px(o, a), py(o, a, z)] : [px(a, o), py(a, o, z)]);
    for (const r of order) {
      const o0 = base + dir * (0.4 + r * ROW_D);
      const o1 = o0 + dir * (ROW_D - 0.35);
      const z = 0.75 + r * ROW_H;
      const face = axis === 'x'
        ? [[o0, from], [o0, to], [o1, to], [o1, from]]
        : [[from, o0], [to, o0], [to, o1], [from, o1]];
      wpoly(g, face, r % 2 ? '#3b4859' : '#333f4e', z);
      quad(g, [at(o0, from, z), at(o0, to, z), at(o0, to, z - ROW_H), at(o0, from, z - ROW_H)], '#1a2028');
      // aisles cut the bank into blocks
      const aisleAt = (a) => {
        const m = ((a % 7.4) + 7.4) % 7.4;
        return m < 0.75;
      };
      for (let a = from - (from % 7.4); a < to; a += 7.4) {
        wpoly(g, axis === 'x'
          ? [[o0, a], [o0, a + 0.75], [o1, a + 0.75], [o1, a]]
          : [[a, o0], [a + 0.75, o0], [a + 0.75, o1], [a, o1]], '#2d3541', z + 0.02);
      }
      for (let seat = 0; seat < 3; seat += 1) {
        const b = o0 + dir * (0.4 + seat * 0.6);
        for (let a = from; a < to; a += 0.52) {
          if (aisleAt(a) || rand() < 0.14) continue;
          const gx = Math.round(axis === 'x' ? px(b, a) : px(a, b)) + (seat ? 1 : 0);
          const gy = Math.round(axis === 'x' ? py(b, a, z + 0.2) : py(a, b, z + 0.2));
          g.fillStyle = rand() < 0.12 ? '#39424f' : pick(CROWD);
          g.globalAlpha = 0.6 + rand() * 0.4;
          g.fillRect(gx, gy - 2, 1, 2);
        }
      }
      g.globalAlpha = 1;
    }
    if (!roofed) return;
    // roof plate: a thin band along the back of the stand, then the building
    // shell behind it with its facade ribs. Seats stay visible underneath.
    const oBack = base + dir * (0.4 + total * ROW_D + 0.6);
    const oLip = base + dir * (0.4 + total * ROW_D * 0.9);
    const zTop = 0.75 + total * ROW_H + 1.9;
    const zLip = zTop - 0.3;
    // outer wall
    const wallOut = oBack + dir * 5;
    const wall = axis === 'x'
      ? [[oBack, from - 6, 0], [oBack, to + 6, 0], [wallOut, to + 6, zTop + 1.2], [wallOut, from - 6, zTop + 1.2]]
      : [[from - 6, oBack, 0], [to + 6, oBack, 0], [to + 6, wallOut, zTop + 1.2], [from - 6, wallOut, zTop + 1.2]];
    wpolyZ(g, wall, '#080b10');
    // facade ribs
    g.strokeStyle = 'rgba(96,112,134,.22)';
    g.lineWidth = 1;
    for (let a = from - 4; a < to + 4; a += 5.2) {
      g.beginPath();
      const p1 = axis === 'x' ? [px(oBack, a), py(oBack, a, 0)] : [px(a, oBack), py(a, oBack, 0)];
      const p2 = axis === 'x' ? [px(wallOut, a), py(wallOut, a, zTop + 1.2)] : [px(a, wallOut), py(a, wallOut, zTop + 1.2)];
      g.moveTo(p1[0], p1[1]);
      g.lineTo(p2[0], p2[1]);
      g.stroke();
    }
    // roof plate
    const plate = axis === 'x'
      ? [[oBack, from - 6, zTop], [oBack, to + 6, zTop], [oLip, to + 6, zLip], [oLip, from - 6, zLip]]
      : [[from - 6, oBack, zTop], [to + 6, oBack, zTop], [to + 6, oLip, zLip], [from - 6, oLip, zLip]];
    wpolyZ(g, plate, '#1b222c');
    // lit lip facing the pitch
    quad(g, [at(oLip, from - 6, zLip), at(oLip, to + 6, zLip), at(oLip, to + 6, zLip - 0.7), at(oLip, from - 6, zLip - 0.7)], '#48535f');
    g.strokeStyle = 'rgba(233,200,106,.34)';
    g.beginPath();
    const a1 = at(oLip, from - 6, zLip - 0.74);
    const a2 = at(oLip, to + 6, zLip - 0.74);
    g.moveTo(a1[0], a1[1]);
    g.lineTo(a2[0], a2[1]);
    g.stroke();
  }

  function boards(g, sides, off, t) {
    const seg = 2.6;
    for (const side of sides) {
      if (side === 'north' || side === 'south') {
        const y = side === 'north' ? -off : PH + off;
        const face = side === 'north' ? -1 : 1;
        for (let x = -4; x < PW + 4; x += seg) {
          const a = x;
          const b = Math.min(x + seg - 0.25, PW + 4);
          quad(g, [
            [px(a, y), py(a, y, t)],
            [px(b, y), py(b, y, t)],
            [px(b, y), py(b, y, 0)],
            [px(a, y), py(a, y, 0)],
          ], Math.round(x / seg) % 3 === 0 ? '#121a26' : '#0b0e14');
          // lit panel stripes read as sponsor boards at this scale
          if (Math.round(x / seg) % 2 === 0) {
            g.fillStyle = Math.round(x / seg) % 4 === 0 ? '#5d7ea6' : C.boardWarm;
            g.globalAlpha = 0.6;
            g.fillRect(Math.round(px(a + 0.4, y)), Math.round(py(a + 0.4, y, t * 0.6)), 4, 1);
            g.fillRect(Math.round(px(a + 1.1, y)), Math.round(py(a + 1.1, y, t * 0.6)), 2, 1);
            g.globalAlpha = 1;
          }
          g.fillStyle = 'rgba(255,255,255,.06)';
          g.fillRect(Math.round(px(a, y)), Math.round(py(a, y, t)) - 1, Math.round(Math.abs(px(b, y) - px(a, y))), 1);
          void face;
        }
      } else {
        const x = side === 'west' ? -off : PW + off;
        for (let y = -4; y < PH + 4; y += seg) {
          const a = y;
          const b = Math.min(y + seg - 0.25, PH + 4);
          quad(g, [
            [px(x, a), py(x, a, t)],
            [px(x, b), py(x, b, t)],
            [px(x, b), py(x, b, 0)],
            [px(x, a), py(x, a, 0)],
          ], Math.round(y / seg) % 3 === 1 ? '#121a26' : '#0b0e14');
        }
      }
    }
  }

  function drawPitch(g) {
    // run-off strip, then the cut surface
    wpoly(g, [[-1.1, -1.1], [PW + 1.1, -1.1], [PW + 1.1, PH + 1.1], [-1.1, PH + 1.1]], '#1b4a2d');
    for (let i = 0; i < 12; i += 1) {
      const x0 = (i * PW) / 12;
      const x1 = x0 + PW / 12;
      wpoly(g, [[x0, 0], [x1, 0], [x1, PH], [x0, PH]], i % 2 ? '#2c7d45' : '#2f8649');
    }
    // a second, crossed set of bands: the checker every modern ground keeps
    for (let i = 0; i < 6; i += 1) {
      const y0 = (i * PH) / 6;
      const y1 = y0 + PH / 6;
      wpoly(g, [[0, y0], [PW, y0], [PW, y1], [0, y1]], i % 2 ? 'rgba(255,255,255,.035)' : 'rgba(0,0,0,.045)');
    }
    // cut grass: a deterministic sprinkle so the surface is not a flat fill
    for (let i = 0; i < 900; i += 1) {
      const x = rand() * PW;
      const y = rand() * PH;
      const gx = Math.round(px(x, y));
      const gy = Math.round(py(x, y));
      g.fillStyle = rand() < 0.5 ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.05)';
      g.fillRect(gx, gy, 1, 1);
    }
    // faint touchline shadow inside the paint
    g.strokeStyle = 'rgba(0,0,0,.12)';
    g.lineWidth = 2;
    wline(g, [0.6, 0.6], [PW - 0.6, 0.6]);
    wline(g, [0.6, PH - 0.6], [PW - 0.6, PH - 0.6]);
    wline(g, [0.6, 0.6], [0.6, PH - 0.6]);
    wline(g, [PW - 0.6, 0.6], [PW - 0.6, PH - 0.6]);
    g.strokeStyle = C.line;
    g.lineWidth = 1;
    wline(g, [0, 0], [PW, 0]);
    wline(g, [PW, 0], [PW, PH]);
    wline(g, [PW, PH], [0, PH]);
    wline(g, [0, PH], [0, 0]);
    wline(g, [PW / 2, 0], [PW / 2, PH]);
    warc(g, PW / 2, PH / 2, 4);
    g.fillStyle = C.line;
    g.fillRect(Math.round(px(PW / 2, PH / 2)) - 1, Math.round(py(PW / 2, PH / 2)) - 1, 2, 2);
    for (const [bx, dir] of [[0, 1], [PW, -1]]) {
      wline(g, [bx, 8], [bx + dir * 6, 8]);
      wline(g, [bx + dir * 6, 8], [bx + dir * 6, 18]);
      wline(g, [bx + dir * 6, 18], [bx, 18]);
      wline(g, [bx, 10.6], [bx + dir * 2.6, 10.6]);
      wline(g, [bx + dir * 2.6, 10.6], [bx + dir * 2.6, 15.4]);
      wline(g, [bx + dir * 2.6, 15.4], [bx, 15.4]);
      // penalty spot and the D outside the box
      const spot = bx + dir * 4.6;
      g.fillRect(Math.round(px(spot, PH / 2)) - 1, Math.round(py(spot, PH / 2)) - 1, 2, 2);
      g.beginPath();
      for (let i = 0; i <= 24; i += 1) {
        const a = (i / 24) * Math.PI * 2;
        const x = spot + Math.cos(a) * 3.4;
        const y = PH / 2 + Math.sin(a) * 3.4;
        if (Math.abs(x - bx) < 5.9) continue;
        const gx = px(x, y);
        const gy = py(x, y);
        if (i === 0) g.moveTo(gx, gy); else g.lineTo(gx, gy);
      }
      g.stroke();
      // corner arcs
      for (const cy of [0, PH]) {
        g.beginPath();
        for (let i = 0; i <= 8; i += 1) {
          const a = (i / 8) * (Math.PI / 2);
          const x = bx + dir * Math.cos(a) * 0.9;
          const y = cy + (cy === 0 ? 1 : -1) * Math.sin(a) * 0.9;
          const gx = px(x, y);
          const gy = py(x, y);
          if (i === 0) g.moveTo(gx, gy); else g.lineTo(gx, gy);
        }
        g.stroke();
      }
    }
    drawGoal(g, 0, -1);
    drawGoal(g, PW, 1);
    for (const [x, y] of [[0, 0], [PW, 0], [PW, PH], [0, PH]]) {
      const fx = Math.round(px(x, y));
      const fy = Math.round(py(x, y));
      g.fillStyle = '#d8d3c4';
      g.fillRect(fx, fy - 9, 1, 9);
      g.fillStyle = C.gold;
      g.fillRect(fx + 1, fy - 9, 3, 2);
      g.fillRect(fx + 1, fy - 7, 2, 1);
    }
  }

  function drawGoal(g, x, dir) {
    const y0 = 11;
    const y1 = 15;
    const h = 2.2;
    const back = x + dir * 1.5;   // net hangs behind the goal line
    g.strokeStyle = 'rgba(228,236,222,.26)';
    g.lineWidth = 1;
    for (let i = 0; i <= 9; i += 1) {
      const y = y0 + ((y1 - y0) * i) / 9;
      wline(g, [back, y], [x, y], h * 0.16);
      wline(g, [back, y], [x, y], h * 0.62);
      wline(g, [back, y], [x, y], h * 0.95);
    }
    for (let i = 0; i <= 10; i += 1) {
      const z = (h * i) / 10;
      wline(g, [back, y0], [back, y1], z * 0.98);
      wline(g, [x, y0], [x, y1], z * 0.6);
    }
    // stanchions at the back of the net
    g.strokeStyle = 'rgba(240,246,236,.5)';
    wline(g, [back, y0], [back, y0], 0);
    g.beginPath();
    g.moveTo(px(back, y0), py(back, y0));
    g.lineTo(px(back, y0), py(back, y0, h * 0.98));
    g.moveTo(px(back, y1), py(back, y1));
    g.lineTo(px(back, y1), py(back, y1, h * 0.98));
    g.moveTo(px(back, y0), py(back, y0, h * 0.98));
    g.lineTo(px(x, y0), py(x, y0, h));
    g.moveTo(px(back, y1), py(back, y1, h * 0.98));
    g.lineTo(px(x, y1), py(x, y1, h));
    g.stroke();
    g.strokeStyle = 'rgba(250,252,244,.95)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(px(x, y0), py(x, y0));
    g.lineTo(px(x, y0), py(x, y0, h));
    g.lineTo(px(x, y1), py(x, y1, h));
    g.lineTo(px(x, y1), py(x, y1));
    g.stroke();
    g.lineWidth = 1;
  }

  /* The establishing shot: the ground from outside, used for the push-in that
     opens the scene. Painted once into its own canvas. */
  function paintFar(g) {
    const SF = 2.3;
    const cx = CW / 2;
    const cy = 138;
    const X = (x, y) => cx + (x - y) * 0.866 * SF;
    const Y = (x, y, z = 0) => cy + (x + y) * 0.5 * SF - z * SF;
    const poly = (pts, fill) => {
      g.beginPath();
      g.moveTo(X(pts[0][0], pts[0][1]), Y(pts[0][0], pts[0][1], pts[0][2] || 0));
      for (let i = 1; i < pts.length; i += 1) g.lineTo(X(pts[i][0], pts[i][1]), Y(pts[i][0], pts[i][1], pts[i][2] || 0));
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    };
    const sky = g.createLinearGradient(0, 0, 0, CH);
    sky.addColorStop(0, '#04060a');
    sky.addColorStop(0.55, '#080c13');
    sky.addColorStop(1, '#0a0f16');
    g.fillStyle = sky;
    g.fillRect(0, 0, CW, CH);
    // plaza and the ring road
    poly([[-70, -70], [110, -70], [110, 100], [-70, 100]], '#0c1117');
    poly([[-46, -46], [86, -46], [86, 78], [-46, 78]], '#0f141c');
    // building shell: the two walls that face us
    const zr = 23;
    poly([[60, -18, zr], [60, 44, zr], [60, 44, 0], [60, -18, 0]], '#151d27');
    poly([[-22, 44, zr], [60, 44, zr], [60, 44, 0], [-22, 44, 0]], '#101721');
    // lit window bands
    for (let i = 0; i < 10; i += 1) {
      const z = 4 + i * 1.9;
      g.fillStyle = i % 3 ? 'rgba(132,164,204,.18)' : 'rgba(233,200,106,.22)';
      g.beginPath();
      g.moveTo(X(60, -16), Y(60, -16, z));
      g.lineTo(X(60, 42), Y(60, 42, z));
      g.lineTo(X(60, 42), Y(60, 42, z - 0.5));
      g.lineTo(X(60, -16), Y(60, -16, z - 0.5));
      g.closePath();
      g.fill();
      g.beginPath();
      g.moveTo(X(-20, 44), Y(-20, 44, z));
      g.lineTo(X(58, 44), Y(58, 44, z));
      g.lineTo(X(58, 44), Y(58, 44, z - 0.5));
      g.lineTo(X(-20, 44), Y(-20, 44, z - 0.5));
      g.closePath();
      g.fill();
    }
    // roof ring with the pitch bowl cut out of it
    poly([[-24, -22, zr], [64, -22, zr], [64, 48, zr], [-24, 48, zr]], '#28323f');
    poly([[-3, -3, zr], [43, -3, zr], [43, 29, zr], [-3, 29, zr]], '#0a1017');
    // the pitch, lit, seen through the opening
    poly([[0.5, 0.5], [39.5, 0.5], [39.5, 25.5], [0.5, 25.5]], '#2c7c45');
    g.strokeStyle = 'rgba(238,244,232,.5)';
    g.lineWidth = 1;
    g.strokeRect(X(0.5, 0.5), Y(0.5, 0.5) - 0, 0.1, 0.1);
    // roof rim
    g.strokeStyle = 'rgba(126,146,172,.42)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(X(-24, 48), Y(-24, 48, zr));
    g.lineTo(X(64, 48), Y(64, 48, zr));
    g.lineTo(X(64, -22), Y(64, -22, zr));
    g.stroke();
    // roof panel seams and the lit inner rim of the bowl
    g.strokeStyle = 'rgba(104,122,146,.18)';
    g.lineWidth = 1;
    for (let x = -20; x < 62; x += 7) {
      g.beginPath();
      g.moveTo(X(x, -20), Y(x, -20, zr));
      g.lineTo(X(x, 46), Y(x, 46, zr));
      g.stroke();
    }
    g.strokeStyle = 'rgba(233,200,106,.30)';
    g.beginPath();
    g.moveTo(X(-3, -3), Y(-3, -3, zr));
    g.lineTo(X(43, -3), Y(43, -3, zr));
    g.lineTo(X(43, 29), Y(43, 29, zr));
    g.lineTo(X(-3, 29), Y(-3, 29, zr));
    g.closePath();
    g.stroke();
    // corner floodlights: only the far pair, so nothing crosses the bowl
    for (const [px0, py0] of [[-24, -22], [64, -22]]) {
      const bx = X(px0, py0);
      const by = Y(px0, py0);
      const top = Y(px0, py0, zr + 16);
      const halo = g.createRadialGradient(bx, top, 2, bx, top, 40);
      halo.addColorStop(0, 'rgba(255,240,200,.35)');
      halo.addColorStop(1, 'rgba(255,240,200,0)');
      g.fillStyle = halo;
      g.fillRect(bx - 40, top - 40, 80, 80);
      g.fillStyle = '#0a0f15';
      g.fillRect(Math.round(bx) - 1, Math.round(top), 2, Math.round(by - top));
      g.fillStyle = '#f4e7bf';
      g.fillRect(Math.round(bx) - 4, Math.round(top) - 3, 9, 3);
    }
    // car park lights, for scale
    for (let i = 0; i < 26; i += 1) {
      const a = rand() * Math.PI * 2;
      const r = 58 + rand() * 30;
      const gx = Math.round(cx + Math.cos(a) * r * 1.35);
      const gy = Math.round(cy + Math.sin(a) * r * 0.72);
      if (gy < 0 || gy > CH) continue;
      g.fillStyle = 'rgba(240,214,160,.30)';
      g.fillRect(gx, gy, 1, 1);
      g.fillStyle = 'rgba(240,214,160,.07)';
      g.fillRect(gx - 2, gy - 1, 5, 3);
    }
    // haze over the far side
    const haze = g.createLinearGradient(0, 0, 0, CH);
    haze.addColorStop(0, 'rgba(8,12,20,.42)');
    haze.addColorStop(0.6, 'rgba(8,12,20,.05)');
    haze.addColorStop(1, 'rgba(8,12,20,.3)');
    g.fillStyle = haze;
    g.fillRect(0, 0, CW, CH);
  }

  (function paint() {
    const g = bgx;
    const sky = g.createLinearGradient(0, 0, 0, CH);
    sky.addColorStop(0, '#05070b');
    sky.addColorStop(0.5, '#090c12');
    sky.addColorStop(1, '#070a0f');
    g.fillStyle = sky;
    g.fillRect(0, 0, CW, CH);
    const halo = g.createRadialGradient(CX + 18, CY + 42, 20, CX + 18, CY + 42, 320);
    halo.addColorStop(0, 'rgba(150,172,200,.16)');
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = halo;
    g.fillRect(0, 0, CW, CH);


    // stadium floor and the two far banks
    wpoly(g, [[-16, -16], [PW + 16, -16], [PW + 16, PH + 16], [-16, PH + 16]], '#0d1219', -0.3);
    // Old Trafford's ring: a deep main stand behind the far touchline, a slightly
    // shallower end, and two lower banks on the near side.
    stand(g, 'x', -1, -30, PH + 30, 7, true);
    stand(g, 'y', -1, -30, PW + 30, 10, true);
    boards(g, ['north', 'west'], 1.7, 0.9);
    // distance haze so the far banks sit back
    const fog = g.createLinearGradient(0, 0, 0, py(PW / 2, 0));
    fog.addColorStop(0, 'rgba(10,15,24,.62)');
    fog.addColorStop(1, 'rgba(10,15,24,0)');
    g.fillStyle = fog;
    g.fillRect(0, 0, CW, py(PW / 2, 0));
    drawPitch(g);
    // four floodlight pools, one per corner of the ground
    for (const [wx, wy] of [[-4, 4], [PW + 4, 4], [4, PH + 4], [PW - 4, PH + 4]]) {
      const cx = px(wx, wy);
      const cy = py(wx, wy);
      const pool = g.createRadialGradient(cx, cy, 12, cx, cy, 210);
      pool.addColorStop(0, 'rgba(255,247,219,.10)');
      pool.addColorStop(0.5, 'rgba(255,247,219,.045)');
      pool.addColorStop(1, 'rgba(255,247,219,0)');
      g.fillStyle = pool;
      g.fillRect(cx - 210, cy - 210, 420, 420);
    }
    // cool falloff towards the back of the ground
    const depth = g.createLinearGradient(0, 0, 0, py(PW / 2, PH / 2));
    depth.addColorStop(0, 'rgba(6,10,18,.26)');
    depth.addColorStop(1, 'rgba(6,10,18,0)');
    g.fillStyle = depth;
    g.fillRect(0, 0, CW, py(PW / 2, PH / 2));
    boards(g, ['south', 'east'], 1.7, 0.95);
    // the near side of the bowl closes the frame at the bottom
    stand(g, 'x', 1, -26, PH + 26, 4, true);
    stand(g, 'y', 1, -26, PW + 26, 5, true);
    // the front rows sit in the camera's shadow
    quad(g, [
      [px(-22, PH + 0.5), py(-22, PH + 0.5)],
      [px(PW + 22, PH + 0.5), py(PW + 22, PH + 0.5)],
      [px(PW + 22, PH + 9), py(PW + 22, PH + 9)],
      [px(-22, PH + 9), py(-22, PH + 9)],
    ], 'rgba(5,7,11,.5)');
    quad(g, [
      [px(PW + 0.5, -22), py(PW + 0.5, -22)],
      [px(PW + 0.5, PH + 22), py(PW + 0.5, PH + 22)],
      [px(PW + 9, PH + 22), py(PW + 9, PH + 22)],
      [px(PW + 9, -22), py(PW + 9, -22)],
    ], 'rgba(5,7,11,.5)');

    const floor = g.createLinearGradient(0, py(PW / 2, PH) - 6, 0, CH);
    floor.addColorStop(0, 'rgba(4,6,9,0)');
    floor.addColorStop(0.35, 'rgba(4,6,9,.55)');
    floor.addColorStop(1, 'rgba(4,6,9,.9)');
    g.fillStyle = floor;
    g.fillRect(0, py(PW / 2, PH) - 6, CW, CH - py(PW / 2, PH) + 6);
    const vig = g.createRadialGradient(CW / 2, CH * 0.5, CH * 0.3, CW / 2, CH * 0.5, CH * 1.05);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,.6)');
    g.fillStyle = vig;
    g.fillRect(0, 0, CW, CH);
  })();

  // ---------- match ----------
  const MATCH = 10;
  const CELEBRATION = 5;
  const GOALS = [
    { t: 2.8, team: 'blue' },
    { t: 5.8, team: 'red' },
    { t: 8.6, team: 'blue' },
  ];

  const state = {
    t: 0,
    phase: 'play',
    score: { blue: 0, red: 0 },
    ball: { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 },
    holder: null,
    players: [],
    goalFlash: 0,
    pending: [],
    confetti: [],
    celebration: 0,
    trophy: 0,
    kickoffAt: 0,
    kickoffTeam: 'blue',
    noPickup: 0,
    shotWindow: 0,
    scriptedTeam: null,
    captain: null,
    winner: null,
  };

  const FORMATION = [
    { role: 'gk', x: 2.2, y: 13 },
    { role: 'df', x: 10.5, y: 8 },
    { role: 'df', x: 10.5, y: 18 },
    { role: 'mf', x: 18, y: 10 },
    { role: 'fw', x: 25, y: 16 },
  ];

  function makePlayer(team, slot) {
    const f = FORMATION[slot];
    const x = team === 'blue' ? f.x : PW - f.x;
    return {
      team,
      slot,
      role: f.role,
      x,
      y: f.y,
      hx: x,
      hy: f.y,
      speed: f.role === 'gk' ? 4.8 : 6.1 + rand() * 0.7,
      anim: rand() * 6,
      pose: 'run',
      guilt: 0,
      jump: 0,
      decision: 0,
      diveDir: 1,
    };
  }

  function resetMatch() {
    state.t = 0;
    state.phase = 'play';
    state.score.blue = 0;
    state.score.red = 0;
    state.players = [];
    for (const team of ['blue', 'red']) {
      for (let i = 0; i < FORMATION.length; i += 1) state.players.push(makePlayer(team, i));
    }
    state.pending = GOALS.map(goal => ({ ...goal, done: false }));
    state.holder = state.players.find(p => p.team === 'blue' && p.role === 'mf');
    state.ball = { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 };
    state.confetti = [];
    state.goalFlash = 0;
    state.celebration = 0;
    state.trophy = 0;
    state.kickoffAt = 0;
    state.noPickup = 0;
    state.shotWindow = 0;
    state.captain = null;
    state.winner = null;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function nearestToBall(team) {
    let best = null;
    let bestD = Infinity;
    for (const p of state.players) {
      if (team && p.team !== team) continue;
      const d = Math.hypot(p.x - state.ball.x, p.y - state.ball.y);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  function shootScripted(team) {
    const dir = team === 'blue' ? 1 : -1;
    const goalX = team === 'blue' ? PW : 0;
    const bx = goalX - dir * (7.5 + rand() * 3);
    const by = 6.5 + rand() * 13;
    const targetY = 11.9 + rand() * 2.2;
    const shooter = nearestToBall(team);
    if (shooter) {
      shooter.x = bx - dir * 0.9;
      shooter.y = by;
      shooter.pose = 'kick';
      shooter.anim = 0;
    }
    const d = Math.hypot(goalX - bx, targetY - by) || 1;
    const speed = 16;
    state.ball.x = bx;
    state.ball.y = by;
    state.ball.z = 0.25;
    state.ball.vx = ((goalX - bx) / d) * speed;
    state.ball.vy = ((targetY - by) / d) * speed;
    state.ball.vz = 2.4;
    state.holder = null;
    state.noPickup = 1.6;
    state.shotWindow = 1.3;
    state.scriptedTeam = team;
    const gk = state.players.find(p => p.team !== team && p.role === 'gk');
    if (gk) {
      gk.guilt = 1.8;
      gk.pose = 'dive';
      gk.diveDir = rand() < 0.5 ? -1 : 1;
    }
  }

  function scoreGoal(team) {
    state.score[team] += 1;
    state.goalFlash = 1;
    state.kickoffAt = state.t + 1.1;
    state.kickoffTeam = team === 'blue' ? 'red' : 'blue';
    state.holder = null;
    for (const p of state.players) if (p.team === team) p.jump = 1;
  }

  function kickoff(team) {
    state.ball = { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 };
    for (const p of state.players) {
      const f = FORMATION[p.slot];
      p.x = p.hx = p.team === 'blue' ? f.x : PW - f.x;
      p.y = p.hy = f.y;
      p.pose = 'run';
      p.jump = 0;
      p.guilt = 0;
      p.decision = 0;
    }
    const taker = state.players.find(p => p.team === team && p.role === 'mf')
      || state.players.find(p => p.team === team && p.role === 'fw');
    if (taker) {
      taker.x = PW / 2 - (team === 'blue' ? 1.1 : -1.1);
      taker.y = PH / 2;
      state.holder = taker;
    }
  }

  function stepPlay(dt) {
    state.t += dt;
    for (const ev of state.pending) {
      if (!ev.done && state.t >= ev.t) {
        ev.done = true;
        shootScripted(ev.team);
      }
    }
    if (state.kickoffAt && state.t >= state.kickoffAt) {
      state.kickoffAt = 0;
      kickoff(state.kickoffTeam);
    }

    const ball = state.ball;
    const live = !state.kickoffAt;

    // press ranking per team keeps the shape instead of a swarm
    const byTeam = { blue: [], red: [] };
    for (const p of state.players) byTeam[p.team].push(p);
    for (const team of ['blue', 'red']) {
      byTeam[team].sort((a, b) => Math.hypot(a.x - ball.x, a.y - ball.y) - Math.hypot(b.x - ball.x, b.y - ball.y));
    }

    for (const p of state.players) {
      if (p.guilt > 0) {
        p.guilt -= dt;
        p.pose = 'dive';
        p.anim += dt * 4;
        continue;
      }
      const dir = p.team === 'blue' ? 1 : -1;
      const ownGoal = p.team === 'blue' ? 0 : PW;
      const rank = byTeam[p.team].indexOf(p);
      let tx = p.hx;
      let ty = p.hy;
      if (p.jump > 0) {
        p.jump = Math.max(0, p.jump - dt * 1.5);
        p.pose = p.jump > 0 ? 'celebrate' : 'run';
      } else if (p === state.holder) {
        tx = clamp(p.x + dir * 8, 3, PW - 3);
        ty = clamp(p.y + Math.sin(state.t * 1.6 + p.slot) * 3, 4, PH - 4);
        p.pose = 'run';
      } else if (p.role === 'gk') {
        tx = ownGoal === 0 ? 1.5 : PW - 1.5;
        ty = clamp(ball.y * 0.45 + PH / 2 * 0.55, 9.5, 16.5);
        p.pose = 'run';
      } else if (state.holder && state.holder.team === p.team) {
        // support the ball carrier: push into the next lane, not into his feet
        const h = state.holder;
        tx = clamp(h.x + dir * (rank === 0 ? 5 : 7), 4, PW - 4);
        ty = clamp(h.y + (p.slot - 2) * 6, 4, PH - 4);
        p.pose = 'run';
      } else if (state.holder) {
        const h = state.holder;
        if (rank === 0) {
          tx = h.x;
          ty = h.y;
          p.pose = 'run';
        } else if (rank === 1) {
          // cover: sit between the ball and our goal
          tx = h.x + (ownGoal - h.x) * 0.35;
          ty = h.y + (PH / 2 - h.y) * 0.3;
          p.pose = 'run';
        } else {
          tx = p.hx + (ball.x - p.hx) * 0.18;
          ty = p.hy + (ball.y - p.hy) * 0.3;
          p.pose = 'run';
        }
      } else {
        if (rank === 0) {
          tx = ball.x;
          ty = ball.y;
          p.pose = 'run';
        } else {
          tx = p.hx + (ball.x - p.hx) * 0.12;
          ty = p.hy + (ball.y - p.hy) * 0.25;
          p.pose = 'run';
        }
      }
      const dx = tx - p.x;
      const dy = ty - p.y;
      const len = Math.hypot(dx, dy) || 1;
      const step = Math.min(len, p.speed * dt);
      p.x += (dx / len) * step;
      p.y += (dy / len) * step;
      p.anim += step * 2.4 + dt * 0.6;
      if (p === state.holder) {
        ball.x = p.x + (p.team === 'blue' ? 0.6 : -0.6);
        ball.y = p.y;
        ball.z = 0.2;
      }
    }

    // pickup
    if (!state.holder && ball.z < 0.9 && live && !(state.noPickup > 0)) {
      const near = nearestToBall(null);
      if (near && Math.hypot(near.x - ball.x, near.y - ball.y) < 0.9) {
        state.holder = near;
        near.decision = 0;
      }
    }
    // tackles
    if (state.holder) {
      for (const p of state.players) {
        if (p.team === state.holder.team || p.guilt > 0) continue;
        if (Math.hypot(p.x - state.holder.x, p.y - state.holder.y) < 0.85 && rand() < dt * 1.1) {
          state.holder = p;
          p.decision = 0;
          break;
        }
      }
    }
    // pass or shoot
    if (state.holder) {
      const h = state.holder;
      const dir = h.team === 'blue' ? 1 : -1;
      const goalX = h.team === 'blue' ? PW : 0;
      const range = Math.abs(goalX - h.x);
      h.decision += dt;
      if (range < 8.5 && h.decision > 0.6 && h.role !== 'gk') {
        const foeGk = state.players.find(p => p.team !== h.team && p.role === 'gk');
        const aimY = foeGk ? clamp(foeGk.y + (rand() - 0.5) * 2, 11.5, 14.5) : PH / 2;
        const d = Math.hypot(goalX - h.x, aimY - h.y) || 1;
        state.ball.vx = ((goalX - h.x) / d) * 13;
        state.ball.vy = ((aimY - h.y) / d) * 13;
        state.ball.vz = 0.8;
        state.holder = null;
        h.pose = 'kick';
        h.anim = 0;
        h.decision = 0;
        const gk = state.players.find(p => p.team !== h.team && p.role === 'gk');
        if (gk) { gk.guilt = 0.9; gk.diveDir = rand() < 0.5 ? -1 : 1; }
      } else if (h.decision > 1.6) {
        const mates = state.players
          .filter(p => p.team === h.team && p !== h && p.role !== 'gk')
          .sort((a, b) => b.x * dir - a.x * dir);
        const mate = mates[0];
        if (mate) {
          const d = Math.hypot(mate.x - h.x, mate.y - h.y) || 1;
          state.ball.vx = ((mate.x - h.x) / d) * 18;
          state.ball.vy = ((mate.y - h.y) / d) * 18;
          state.ball.vz = 0.9;
          state.holder = null;
          h.pose = 'kick';
          h.anim = 0;
          h.decision = 0;
        }
      }
    }
    // ball
    if (!state.holder) {
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      ball.z = Math.max(0, ball.z + ball.vz * dt);
      ball.vz -= 6.5 * dt;
      const air = ball.z > 0.05 ? 0.15 : 2.4;
      const f = Math.exp(-air * dt);
      ball.vx *= f;
      ball.vy *= f;
      if (ball.z <= 0.02) {
        ball.z = 0;
        ball.vz = 0;
      }
      if (!state.kickoffAt && ball.z < 2.2 && ball.y > 10.8 && ball.y < 15.2) {
        const atGoal = ball.x > PW - 0.3 ? 'blue' : ball.x < 0.3 ? 'red' : null;
        if (atGoal) {
          if (state.shotWindow > 0 && state.scriptedTeam === atGoal) scoreGoal(atGoal);
          else {
            // keeper smothers anything that is not the scripted chance
            ball.x = atGoal === 'blue' ? PW - 1.7 : 1.7;
            ball.vx = atGoal === 'blue' ? -1.6 : 1.6;
            ball.vy *= 0.3;
            ball.vz = 1;
          }
        }
      }
      if (ball.x < -1.5 || ball.x > PW + 1.5 || ball.y < -1.5 || ball.y > PH + 1.5) {
        ball.x = clamp(ball.x, 2, PW - 2);
        ball.y = clamp(ball.y, 2, PH - 2);
        ball.vx = ball.vy = ball.vz = 0;
        ball.z = 0;
        const taker = nearestToBall(null);
        state.holder = taker;
        if (taker) taker.decision = 0;
      }
    }
    if (state.goalFlash > 0) state.goalFlash = Math.max(0, state.goalFlash - dt * 1.3);
    for (const p of state.players) {
      if (p.pose === 'kick') {
        p.anim += dt * 3;
        if (p.anim > 0.8) p.pose = 'run';
      }
    }
    if (state.t >= MATCH) startCelebration();
  }

  function startCelebration() {
    state.phase = 'celebrate';
    state.celebration = 0;
    state.holder = null;
    state.winner = 'blue';
    let best = null;
    for (const p of state.players) {
      if (p.team !== 'blue' || p.role === 'gk') continue;
      const d = Math.hypot(p.x - PW / 2, p.y - PH / 2);
      if (!best || d < best.d) best = { p, d };
    }
    state.captain = best ? best.p : null;
    if (state.captain) {
      state.captain.x = PW / 2;
      state.captain.y = PH / 2 + 1.4;
      state.captain.pose = 'trophy';
    }
    state.kickoffAt = 0;
  }

  function stepCelebration(dt) {
    state.celebration += dt;
    state.trophy = Math.min(1, state.trophy + dt * 0.9);
    const cap = state.captain;
    if (cap) {
      cap.anim += dt * 3;
      cap.pose = 'trophy';
    }
    const others = state.players.filter(p => p.team === 'blue' && p !== cap);
    let i = 0;
    for (const p of others) {
      const ang = -Math.PI / 2 + (i / others.length) * Math.PI * 2;
      i += 1;
      const tx = PW / 2 + Math.cos(ang) * 5;
      const ty = PH / 2 + Math.sin(ang) * 5;
      const dx = tx - p.x;
      const dy = ty - p.y;
      const len = Math.hypot(dx, dy) || 1;
      const step = Math.min(len, 3.4 * dt);
      p.x += (dx / len) * step;
      p.y += (dy / len) * step;
      p.anim += dt * 4;
      p.pose = 'celebrate';
      p.jump = Math.max(0, Math.sin(state.celebration * 4 + i)) * 0.22;
    }
    for (const p of state.players) {
      if (p.team === 'blue' || p === cap) continue;
      // losers walk off toward their own end, away from the trophy
      const tx = Math.max(0.8, p.x - 3 * dt);
      const ty = p.y + (p.hy - p.y) * dt;
      p.x = tx;
      p.y = ty;
      p.anim += dt * 2;
      p.pose = 'walk';
      p.jump = 0;
    }
    if (state.celebration < 4.5) {
      for (let n = 0; n < 2; n += 1) {
        state.confetti.push({
          x: CW / 2 + (rand() - 0.5) * 150,
          y: -12 - rand() * 30,
          vx: (rand() - 0.5) * 14,
          vy: 26 + rand() * 26,
          r: rand() * 6.28,
          vr: (rand() - 0.5) * 7,
          c: pick([C.gold, '#f7ecc9', C.blue, '#e2e8f2']),
        });
      }
    }
    for (const c of state.confetti) {
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.r += c.vr * dt;
      c.vx += Math.sin(c.y * 0.07) * 14 * dt;
    }
    state.confetti = state.confetti.filter(c => c.y < CH + 14);
    if (state.celebration > CELEBRATION) resetMatch();
  }

  // ---------- actors ----------
  function drawShadow(g, x, y, w) {
    g.fillStyle = 'rgba(0,0,0,.32)';
    g.fillRect(Math.round(x - w), Math.round(y - 1), w * 2, 2);
    g.fillRect(Math.round(x - w + 1), Math.round(y - 2), w * 2 - 2, 1);
  }

  function drawPlayer(g, p) {
    const X = Math.round(px(p.x, p.y));
    const Y = Math.round(py(p.x, p.y, 0) - p.jump * S);
    const shirt = p.team === 'blue' ? C.blue : C.red;
    const shirtD = p.team === 'blue' ? C.blueDark : C.redDark;
    const deep = p.team === 'blue' ? C.blueDeep : C.redDeep;
    drawShadow(g, X, Y, 4);
    const t = p.anim;
    if (p.pose === 'dive') {
      const dir = p.diveDir || 1;
      g.fillStyle = shirtD;
      g.fillRect(X - 6 * dir, Y - 10, 10, 5);
      g.fillStyle = shirt;
      g.fillRect(X - 6 * dir, Y - 9, 8, 4);
      g.fillStyle = C.skin;
      g.fillRect(X + 3 * dir, Y - 9, 3, 3);
      g.fillStyle = C.boot;
      g.fillRect(X - 8 * dir, Y - 6, 2, 2);
      return;
    }
    const swing = Math.round(Math.sin(t * 2.1) * (p.pose === 'walk' ? 0.6 : 1));
    const bob = p.pose === 'run' ? (Math.sin(t * 4.2) > 0 ? 1 : 0) : 0;
    const top = Y - bob;
    // shorts, socks, boots
    g.fillStyle = deep;
    g.fillRect(X - 3, top - 7, 2, 3);
    g.fillRect(X + 1, top - 7, 2, 3);
    g.fillStyle = shirtD;
    g.fillRect(X - 3 + swing, top - 4, 2, 2);
    g.fillRect(X + 1 - swing, top - 4, 2, 2);
    g.fillStyle = C.boot;
    g.fillRect(X - 3 + swing, top - 2, 2, 2);
    g.fillRect(X + 1 - swing, top - 2, 2, 2);
    // shorts + torso
    g.fillStyle = deep;
    g.fillRect(X - 3, top - 9, 6, 3);
    g.fillStyle = shirt;
    g.fillRect(X - 3, top - 15, 7, 6);
    g.fillStyle = shirtD;
    g.fillRect(X - 3, top - 10, 7, 1);
    g.fillStyle = 'rgba(255,255,255,.16)';
    g.fillRect(X - 3, top - 15, 7, 1);
    // arms
    if (p.pose === 'celebrate' || p.pose === 'trophy') {
      g.fillStyle = shirt;
      g.fillRect(X - 5, top - 21, 2, 7);
      g.fillRect(X + 4, top - 21, 2, 7);
      g.fillStyle = C.skin;
      g.fillRect(X - 5, top - 23, 2, 2);
      g.fillRect(X + 4, top - 23, 2, 2);
    } else if (p.pose === 'kick') {
      g.fillStyle = shirt;
      g.fillRect(X - 5, top - 14, 2, 5);
      g.fillRect(X + 4, top - 15, 2, 5);
      g.fillStyle = shirtD;
      g.fillRect(X + 2, top - 5, 3, 2);
      g.fillStyle = C.boot;
      g.fillRect(X + 4, top - 4, 3, 2);
    } else {
      g.fillStyle = shirt;
      g.fillRect(X - 5, top - 14 - swing, 2, 5);
      g.fillRect(X + 4, top - 14 + swing, 2, 5);
    }
    // head
    g.fillStyle = C.skin;
    g.fillRect(X - 2, top - 19, 4, 4);
    g.fillStyle = C.hair;
    g.fillRect(X - 2, top - 20, 4, 2);
  }

  function drawBall(g) {
    const b = state.ball;
    const X = Math.round(px(b.x, b.y));
    const ground = Math.round(py(b.x, b.y, 0));
    const Y = Math.round(py(b.x, b.y, b.z));
    g.fillStyle = 'rgba(0,0,0,.3)';
    g.fillRect(X - 2, ground - 1, 4, 1);
    g.fillStyle = 'rgba(255,255,255,.16)';
    g.fillRect(X - 2, Y - 4, 5, 5);
    g.fillStyle = '#fbf9f2';
    g.fillRect(X - 1, Y - 4, 3, 3);
    g.fillStyle = '#bdbab0';
    g.fillRect(X - 1, Y - 2, 3, 1);
  }

  function drawTrophy(g, p) {
    const X = Math.round(px(p.x, p.y));
    const Y = Math.round(py(p.x, p.y, 0) - p.jump * S);
    const lift = 8 + Math.sin(state.celebration * 2.4) * 2;
    const ty = Math.round(Y - 26 - lift);
    g.fillStyle = C.gold;
    g.fillRect(X - 3, ty, 7, 2);
    g.fillRect(X - 2, ty + 2, 5, 2);
    g.fillRect(X - 1, ty + 4, 3, 2);
    g.fillStyle = C.goldDeep;
    g.fillRect(X - 5, ty - 1, 2, 3);
    g.fillRect(X + 4, ty - 1, 2, 3);
    g.fillRect(X - 4, ty + 6, 9, 2);
    g.fillStyle = '#fbf0cd';
    g.fillRect(X - 2, ty, 2, 1);
    g.fillRect(X - 4, ty + 6, 3, 1);
    if (Math.sin(state.celebration * 7) > 0.2) {
      g.fillStyle = '#fffaea';
      g.fillRect(X + 6, ty - 4, 1, 3);
      g.fillRect(X + 5, ty - 3, 3, 1);
    }
  }

  // ---------- stadium scoreboard ----------
  const GLYPHS = {
    0: ['111', '101', '101', '101', '111'],
    1: ['010', '110', '010', '010', '111'],
    2: ['111', '001', '111', '100', '111'],
    3: ['111', '001', '111', '001', '111'],
    4: ['101', '101', '111', '001', '001'],
    5: ['111', '100', '111', '001', '111'],
    6: ['111', '100', '111', '101', '111'],
    7: ['111', '001', '010', '010', '010'],
    8: ['111', '101', '111', '101', '111'],
    9: ['111', '101', '111', '001', '111'],
    ':': ['000', '010', '000', '010', '000'],
    F: ['111', '100', '111', '100', '100'],
    T: ['111', '010', '010', '010', '010'],
    '-': ['000', '000', '111', '000', '000'],
  };
  function drawDigits(g, text, x, y, scale, color) {
    g.fillStyle = color;
    let cursor = x;
    for (const ch of text) {
      const glyph = GLYPHS[ch];
      if (glyph) {
        for (let r = 0; r < 5; r += 1) {
          for (let c = 0; c < 3; c += 1) {
            if (glyph[r][c] === '1') g.fillRect(cursor + c * scale, y + r * scale, scale, scale);
          }
        }
      }
      cursor += 4 * scale;
    }
  }

  function drawScoreboard(g) {
    const bw = 96;
    const bh = 38;
    const cx = Math.round(px(12, -9));
    const cy = Math.round(py(12, -9, 2.8));
    const x = cx - bw / 2;
    const y = cy - bh / 2;
    const final = state.phase === 'celebrate';
    // screen spill
    const spill = g.createRadialGradient(cx, y + bh / 2, 6, cx, y + bh / 2, bw * 0.95);
    spill.addColorStop(0, 'rgba(150,190,230,.13)');
    spill.addColorStop(1, 'rgba(150,190,230,0)');
    g.fillStyle = spill;
    g.fillRect(cx - bw, y - bh, bw * 2, bh * 3);
    // suspension
    g.fillStyle = '#0a0e14';
    g.fillRect(x + 14, y + bh, 2, 20);
    g.fillRect(x + bw - 16, y + bh, 2, 20);
    // housing
    g.fillStyle = '#060a0f';
    g.fillRect(x - 4, y - 4, bw + 8, bh + 8);
    g.fillStyle = final ? '#3a3418' : '#232c38';
    g.fillRect(x - 3, y - 3, bw + 6, 2);
    g.fillRect(x - 3, y + bh + 1, bw + 6, 2);
    g.fillRect(x - 3, y - 3, 2, bh + 6);
    g.fillRect(x + bw + 1, y - 3, 2, bh + 6);
    // screen
    g.fillStyle = '#0b1219';
    g.fillRect(x, y, bw, bh);
    g.fillStyle = final ? C.gold : 'rgba(201,164,92,.55)';
    g.fillRect(x, y - 1, bw, 1);
    g.fillStyle = 'rgba(120,160,200,.06)';
    g.fillRect(x, y, bw, 1);
    // team blocks
    g.fillStyle = C.blue;
    g.fillRect(x + 8, y + 8, 9, 9);
    g.fillStyle = C.red;
    g.fillRect(x + bw - 17, y + 8, 9, 9);
    // score
    const left = String(state.score.blue);
    const right = String(state.score.red);
    drawDigits(g, left, x + 32, y + 8, 3, '#f6f1de');
    drawDigits(g, ':', x + 46, y + 8, 3, 'rgba(246,241,222,.45)');
    drawDigits(g, right, x + 54, y + 8, 3, '#f6f1de');
    // clock line
    if (final) {
      drawDigits(g, 'F-T', x + 40, y + 27, 1, C.gold);
    } else {
      const secs = Math.min(MATCH, Math.floor(state.t));
      drawDigits(g, `0:${String(secs).padStart(2, '0')}`, x + 36, y + 27, 1, 'rgba(233,200,106,.9)');
    }
  }

  function drawConfetti(g) {
    for (const c of state.confetti) {
      g.save();
      g.translate(Math.round(c.x), Math.round(c.y));
      g.rotate(c.r);
      g.fillStyle = c.c;
      g.fillRect(-1, -1, 3, 2);
      g.restore();
    }
  }

  function drawSpotlight(g) {
    if (state.phase !== 'celebrate') return;
    const k = Math.min(1, state.celebration / 0.9);
    const cx = px(PW / 2, PH / 2);
    const cy = py(PW / 2, PH / 2);
    const r = 78 + Math.sin(state.celebration * 1.7) * 6;
    const grad = g.createRadialGradient(cx, cy - 8, 4, cx, cy - 8, r);
    grad.addColorStop(0, `rgba(255,238,190,${0.18 * k})`);
    grad.addColorStop(1, 'rgba(255,238,190,0)');
    g.fillStyle = grad;
    g.fillRect(cx - r, cy - r, r * 2, r * 2);
  }

  function render() {
    ctx.clearRect(0, 0, CW, CH);
    const actors = [...state.players].sort((a, b) => (a.x + a.y) - (b.x + b.y));
    const ballDepth = state.ball.x + state.ball.y;
    let ballDrawn = false;
    for (const p of actors) {
      if (!ballDrawn && p.x + p.y > ballDepth) {
        drawBall(ctx);
        ballDrawn = true;
      }
      drawPlayer(ctx, p);
      if (state.phase === 'celebrate' && p === state.captain) drawTrophy(ctx, p);
    }
    if (!ballDrawn) drawBall(ctx);
    drawSpotlight(ctx);
    drawConfetti(ctx);
    if (state.goalFlash > 0) {
      ctx.fillStyle = `rgba(255,246,220,${state.goalFlash * 0.15})`;
      ctx.fillRect(0, 0, CW, CH);
    }
    // the jumbotron hangs over the ground, so it never gets occluded
    drawScoreboard(ctx);
  }

  // ---------- HUD ----------
  let lastHud = '';
  function updateHud() {
    const secs = Math.min(MATCH, Math.floor(state.t));
    const clock = state.phase === 'celebrate' ? 'FULL TIME' : `00:${String(secs).padStart(2, '0')}`;
    const key = `${state.score.blue}-${state.score.red}-${clock}`;
    if (key === lastHud) return;
    lastHud = key;
    if (hud.blue) hud.blue.textContent = String(state.score.blue);
    if (hud.red) hud.red.textContent = String(state.score.red);
    if (hud.clock) hud.clock.textContent = clock;
    if (hud.state) {
      hud.state.textContent = state.phase === 'celebrate' ? 'BLUE WINS' : 'LIVE';
      hud.state.classList.toggle('is-final', state.phase === 'celebrate');
    }
  }

  // ---------- loop ----------
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let raf = 0;
  let last = 0;
  let running = false;

  function tick(now) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now;
    if (state.phase === 'play') stepPlay(dt); else stepCelebration(dt);
    render();
    updateHud();
    raf = requestAnimationFrame(tick);
  }

  let stillDrawn = false;
  function start() {
    if (running || reduce.matches) {
      if (reduce.matches && !stillDrawn) {
        stillDrawn = true;
        state.t = 11;
        for (let i = 0; i < 40; i += 1) stepPlay(0.2);
        render();
        updateHud();
      }
      return;
    }
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
  }

  const farCanvas = document.querySelector('canvas[data-pitch-far]');
  if (farCanvas) paintFar(farCanvas.getContext('2d'));

  resetMatch();
  render();
  updateHud();

  const stage = canvas.closest('[data-pitch-stage]') || canvas;
  const slideEl = canvas.closest('.hero-slide--pitch');
  let introPlayed = false;
  const playIntro = () => {
    if (introPlayed || !slideEl || reduce.matches) return;
    introPlayed = true;
    slideEl.classList.add('is-intro');
    setTimeout(() => slideEl.classList.remove('is-intro'), 2600);
  };
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) { stop(); return; }
      if (!introPlayed) {
        playIntro();
        setTimeout(start, 1500);
      } else {
        start();
      }
    }, { threshold: 0.12 }).observe(stage);
  } else {
    start();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop(); else start();
  });
  if (reduce.addEventListener) reduce.addEventListener('change', () => { stop(); start(); });
})();
