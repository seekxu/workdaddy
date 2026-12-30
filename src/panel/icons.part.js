    // ===== 图标库（出厂图标 + 自定义上传，localStorage 持久化；只驱动程序与任务栏图标）=====
    var avatarLibrary = createAvatarLibrary({
      getItem: function (key) { return localStorage.getItem(key); },
      setItem: function (key, value) { localStorage.setItem(key, value); },
      removeItem: function (key) { localStorage.removeItem(key); },
    });
    // 旧版本把选中的图标写到过左下角用户头像：这里移除该节点，并把被隐藏、被清掉背景的官方头像还原
    var restoredOldAvatarDom = false;
    function restoreAvatarDom() {
      var applied = document.querySelectorAll('[data-wbs-avatar-app]');
      for (var i = 0; i < applied.length; i++) {
        var wrap = applied[i].parentNode;
        applied[i].remove();
        if (!wrap) continue;
        wrap.style.backgroundImage = '';
        var imgs = wrap.querySelectorAll('img');
        for (var j = 0; j < imgs.length; j++) {
          imgs[j].style.visibility = '';
          imgs[j].style.display = '';
        }
      }
    }

    // SVG → PNG dataURL
    function svgToPng(svgStr, size) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = size; c.height = size;
            c.getContext('2d').drawImage(img, 0, 0, size, size);
            resolve(c.toDataURL('image/png'));
          } catch (e) { resolve(null); }
        };
        img.onerror = function () { resolve(null); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr);
      });
    }
    // ===== 机器人图标生成器 =====
    // 逻辑与配色逐项复刻 design/avatar-system/gen_avatars.py（品牌原色为基座，其余 12 色继承品牌明暗节奏换相）。
    var AVATAR_BRAND_BG = ['#34363d', '#17181d', '#050506'];
    var AVATAR_BRAND_SIDE = ['#e3e6da', '#b5bdae', '#8b9785'];
    var AVATAR_BRAND_RADIAL = ['#fffef7', '#eeeee9', '#dce0d4', '#b7c0ac'];
    var AVATAR_BRAND_ANTENNA = ['#fffef7', '#eeeee9', '#bac3b0'];
    var AVATAR_BRAND_EYE = ['#465443', '#687267'];
    var AVATAR_APP_MASK = 'M360 0H664C790 0 853 0 901 24C944 46 978 80 1000 123C1024 171 1024 234 1024 360' +
      'V664C1024 790 1024 853 1000 901C978 944 944 978 901 1000C853 1024 790 1024 664 1024' +
      'H360C234 1024 171 1024 123 1000C80 978 46 944 24 901C0 853 0 790 0 664V360' +
      'C0 234 0 171 24 123C46 80 80 46 123 24C171 0 234 0 360 0Z';
    var AVATAR_EYE = '#465443', AVATAR_BLUSH = '#ff9eb0', AVATAR_DECO = '#a8b0c0';
    // 12 色系：[key, 名称, 色相, 饱和增强倍数]
    var AVATAR_FAMILIES = [
      ['warm', '暖白', 40, 1.2], ['cool', '冷白', 214, 1.3], ['cream', '米白', 45, 1.8],
      ['pink', '粉白', 8, 1.9], ['lilac', '紫白', 268, 1.9], ['silver', '银白', 220, 0.8],
      ['aqua', '青白', 178, 1.4], ['butter', '奶油', 36, 2.6], ['mint', '薄荷白', 145, 1.8],
      ['sky', '天蓝白', 205, 2.2], ['lemon', '柠檬白', 52, 2.4], ['rose', '玫瑰白', 340, 1.9],
    ];
    // 天线球色 9 色：[key, 名称, 色相, 饱和增强倍数]
    // 只保留肉眼可分辨的色相，去掉近重复色（玫瑰红/桃粉≈珊瑚红、金≈柠黄）
    var AVATAR_BALLS = [
      ['coral', '珊瑚红', 348, 4.5], ['amber', '琥珀橙', 32, 4.8], ['lemonj', '柠黄', 48, 4.8],
      ['lime', '青柠', 85, 4.2], ['mintj', '薄荷绿', 158, 3.4], ['teal', '青绿', 175, 3.8],
      ['skyj', '天蓝', 200, 4.8], ['indigo', '靛蓝', 240, 4.0], ['violet', '紫', 262, 4.0],
    ];
    // 9 款表情：[key, 名称]
    var AVATAR_EXPRS = [
      ['classic', '经典'], ['smile', '微笑'], ['happy', '开心'], ['wink', '眨眼'], ['cool', '酷'],
      ['think', '思考'], ['love', '爱心'], ['sleepy', '困倦'], ['focus', '专注'],
    ];
    function avatarRgb(hexStr) {
      return [parseInt(hexStr.slice(1, 3), 16) / 255, parseInt(hexStr.slice(3, 5), 16) / 255, parseInt(hexStr.slice(5, 7), 16) / 255];
    }
    function avatarHex2(r, g, b) {
      return '#' + [r, g, b].map(function (v) {
        // 与 Python round() 一致：四舍六入、正好 .5 取偶数，保证取色与 gen_avatars.py 完全相同
        var x = Math.max(0, Math.min(1, v)) * 255, f = Math.floor(x), diff = x - f, n;
        if (diff > 0.5) n = f + 1;
        else if (diff < 0.5) n = f;
        else n = f % 2 === 0 ? f : f + 1;
        return (n < 16 ? '0' : '') + n.toString(16);
      }).join('');
    }
    // colorsys.hls_to_rgb 的单通道取值
    function avatarHueChannel(m1, m2, hue) {
      var h = hue % 1;
      if (h < 0) h += 1;
      if (h < 1 / 6) return m1 + (m2 - m1) * h * 6;
      if (h < 0.5) return m2;
      if (h < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - h) * 6;
      return m1;
    }
    function avatarHlsHex(hue, l, s) {
      var h = hue % 1;
      if (h < 0) h += 1;
      if (!s) return avatarHex2(l, l, l);
      var m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
      var m1 = 2 * l - m2;
      return avatarHex2(avatarHueChannel(m1, m2, h + 1 / 3), avatarHueChannel(m1, m2, h), avatarHueChannel(m1, m2, h - 1 / 3));
    }
    // 继承品牌该档的明度与染色强度，只换色相（k 为饱和增强，targetL 为强制明度）
    function avatarRecolor(hexStr, hue, k, targetL) {
      var rgb = avatarRgb(hexStr);
      var maxc = Math.max(rgb[0], rgb[1], rgb[2]), minc = Math.min(rgb[0], rgb[1], rgb[2]);
      // 与 colorsys.rgb_to_hls 同一运算顺序（sumc 先加再除），否则个别色会差 1/255
      var sumc = maxc + minc, rangec = maxc - minc;
      var l = sumc / 2, s = 0;
      if (maxc !== minc) s = l <= 0.5 ? rangec / sumc : rangec / (2 - sumc);
      s = Math.min(1, s * (typeof k === 'number' ? k : 1));
      if (typeof targetL === 'number') l = targetL;
      var hue360 = ((hue % 360) + 360) % 360;
      return avatarHlsHex(hue360 / 360, l, s);
    }
    function avatarTone(list, key) {
      for (var i = 0; i < list.length; i++) if (list[i][0] === key) return list[i];
      return null;
    }
    function avatarShellColors(key) {
      if (key === 'brand') return { radial: AVATAR_BRAND_RADIAL.slice(), side: AVATAR_BRAND_SIDE.slice() };
      var tone = avatarTone(AVATAR_FAMILIES, key);
      if (!tone) tone = AVATAR_FAMILIES[0];
      var h = tone[2], k = tone[3];
      return {
        radial: AVATAR_BRAND_RADIAL.map(function (c) { return avatarRecolor(c, h, k); }),
        side: AVATAR_BRAND_SIDE.map(function (c) { return avatarRecolor(c, h, k); }),
      };
    }
    function avatarBallColors(key) {
      if (key === 'brand') return AVATAR_BRAND_ANTENNA.slice();
      var ball = avatarTone(AVATAR_BALLS, key);
      if (!ball) return AVATAR_BRAND_ANTENNA.slice();
      // 球与外壳同一套三段材质，整体压暗提饱和，成为视觉焦点
      var targets = [0.80, 0.66, 0.50];
      return AVATAR_BRAND_ANTENNA.map(function (c, i) { return avatarRecolor(c, ball[2], ball[3], targets[i]); });
    }
    function avRect(x, y, w, h, rx, fill, opacity) {
      return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + rx + '" fill="' + fill + '"' +
        (opacity === undefined ? '' : ' fill-opacity="' + opacity + '"') + '/>';
    }
    function avCircle(cx, cy, r, fill, opacity) {
      return '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="' + fill + '"' +
        (opacity === undefined ? '' : ' fill-opacity="' + opacity + '"') + '/>';
    }
    function avEllipse(cx, cy, rx, ry, fill, opacity) {
      return '<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + rx + '" ry="' + ry + '" fill="' + fill + '"' +
        (opacity === undefined ? '' : ' fill-opacity="' + opacity + '"') + '/>';
    }
    function avPath(d, stroke, width, linejoin) {
      return '<path d="' + d + '" stroke="' + stroke + '" stroke-width="' + width + '" fill="none" stroke-linecap="round"' +
        (linejoin ? ' stroke-linejoin="round"' : '') + '/>';
    }
    // 眼睛高光（左右各一，需与眼球交替叠放）
    function avEyeGlowL() { return avRect(259, 430, 99, 158, 49.5, '#fff', 0.6); }
    function avEyeGlowR() { return avRect(469, 430, 108, 162, 54, '#fff', 0.6); }
    function avClassicEyes() {
      return avEyeGlowL() + avRect(259, 425, 99, 158, 49.5, AVATAR_EYE) + avEyeGlowR() + avRect(469, 425, 108, 162, 54, AVATAR_EYE);
    }
    // 返回 [眼睛, 嘴]，与 gen_avatars.py 的 EXPR 定义一致
    function avatarExprParts(expr) {
      var eye = AVATAR_EYE;
      if (expr === 'smile') return [avClassicEyes(), avPath('M340 626 Q415 684 490 626', eye, 22)];
      if (expr === 'happy') {
        return [
          avCircle(308, 504, 54, eye) + avCircle(523, 506, 58, eye) + avCircle(286, 482, 14, '#fff', 0.85) + avCircle(501, 484, 14, '#fff', 0.85),
          avPath('M352 628 Q383 672 415 638 Q447 672 478 628', eye, 22, true),
        ];
      }
      if (expr === 'wink') {
        return [
          avEyeGlowL() + avRect(259, 425, 99, 158, 49.5, eye) + avPath('M470 500 Q523 458 576 500', eye, 22),
          avPath('M372 640 Q415 664 462 622', eye, 20),
        ];
      }
      if (expr === 'cool') {
        return [
          avRect(248, 452, 104, 74, 22, '#1f2430') + avRect(468, 452, 104, 74, 22, '#1f2430') +
            avRect(352, 480, 116, 14, 7, '#1f2430') + avRect(258, 462, 26, 10, 5, '#5b6472', 0.7) + avRect(478, 462, 26, 10, 5, '#5b6472', 0.7),
          avPath('M352 646 Q425 664 492 618', eye, 20),
        ];
      }
      if (expr === 'think') {
        return [
          avEyeGlowL() + avRect(259, 430, 90, 150, 45, eye) + avEllipse(523, 500, 48, 34, eye) + avCircle(512, 492, 9, '#fff', 0.8),
          avPath('M376 650 Q415 630 456 648', eye, 20),
        ];
      }
      if (expr === 'love') {
        var blush = avEllipse(236, 598, 36, 21, AVATAR_BLUSH, 0.8) + avEllipse(594, 598, 36, 21, AVATAR_BLUSH, 0.8);
        return [
          '<path d="M308 468 C278 432 250 452 256 492 L308 544 L360 492 C366 452 338 432 308 468 Z" fill="#E94560"/>' +
            '<path d="M523 470 C493 434 465 454 471 494 L523 546 L575 494 C581 454 553 434 523 470 Z" fill="#E94560"/>',
          blush + avPath('M394 634 Q415 660 436 634', eye, 18),
        ];
      }
      if (expr === 'sleepy') {
        return [avPath('M252 514 Q308 478 364 514', eye, 24) + avPath('M466 516 Q523 480 580 516', eye, 24), avEllipse(415, 646, 14, 9, eye)];
      }
      if (expr === 'focus') {
        return [
          avPath('M250 466 L366 490', eye, 18) + avPath('M576 466 L460 490', eye, 18) + avRect(252, 500, 112, 26, 13, eye) + avRect(470, 500, 112, 26, 13, eye),
          avRect(372, 636, 86, 16, 8, eye),
        ];
      }
      return [avClassicEyes(), ''];
    }
    // 表情装饰（困倦的 zzz + 气泡、思考的问号）
    function avatarExprDeco(expr) {
      if (expr === 'sleepy') {
        return '<text x="548" y="446" font-family="Arial" font-size="48" font-weight="bold" fill="' + AVATAR_DECO + '" opacity="0.9">z</text>' +
          '<text x="586" y="412" font-family="Arial" font-size="36" font-weight="bold" fill="' + AVATAR_DECO + '" opacity="0.8">z</text>' +
          '<text x="616" y="386" font-family="Arial" font-size="26" font-weight="bold" fill="' + AVATAR_DECO + '" opacity="0.7">z</text>' +
          '<circle cx="474" cy="630" r="28" fill="#dbeafe" fill-opacity="0.72" stroke="#93c5fd" stroke-width="4"/>' +
          '<circle cx="463" cy="619" r="8" fill="#fff" fill-opacity="0.85"/>';
      }
      if (expr === 'think') return '<text x="596" y="452" font-family="Arial" font-size="92" font-weight="bold" fill="' + AVATAR_DECO + '" opacity="0.9">?</text>';
      return '';
    }
    // 生成完整图标 SVG（1024 画布 + rotate(8 512 540) + 品牌渐变背景 + app-mask 圆角）
    function buildAvatarSvg(expr, shell, ball) {
      var parts = avatarExprParts(expr);
      var eyes = parts[0], mouth = parts[1];
      var sh = avatarShellColors(shell);
      var s1 = sh.side[0], s2 = sh.side[1], ss = sh.side[2];
      var r1 = sh.radial[0], r2 = sh.radial[1], r3 = sh.radial[2], r4 = sh.radial[3];
      var bc = avatarBallColors(ball), b1 = bc[0], b2 = bc[1], b3 = bc[2];
      var poleDefs, ballFill;
      if (ball === 'brand') {
        // 品牌球时杆与球同材质，保持一体
        poleDefs = '<linearGradient id="antenna" x1="461" y1="157" x2="506" y2="312" gradientUnits="userSpaceOnUse">' +
          '<stop stop-color="' + b1 + '"/><stop offset="0.6" stop-color="' + b2 + '"/><stop offset="1" stop-color="' + b3 + '"/></linearGradient>';
        ballFill = 'url(#antenna)';
      } else {
        // 彩色球时杆回到外壳色
        poleDefs = '<linearGradient id="pole" x1="461" y1="157" x2="506" y2="312" gradientUnits="userSpaceOnUse">' +
          '<stop stop-color="' + r1 + '"/><stop offset="0.6" stop-color="' + r2 + '"/><stop offset="1" stop-color="' + r4 + '"/></linearGradient>' +
          '<linearGradient id="ball" x1="447" y1="154" x2="500" y2="310" gradientUnits="userSpaceOnUse">' +
          '<stop stop-color="' + b1 + '"/><stop offset="0.55" stop-color="' + b2 + '"/><stop offset="1" stop-color="' + b3 + '"/></linearGradient>';
        ballFill = 'url(#ball)';
      }
      var eyeDefs = '';
      if (shell === 'brand' && expr === 'classic') {
        eyes = eyes.split('fill="' + AVATAR_EYE + '"').join('fill="url(#eyes)"');
        eyeDefs = '<linearGradient id="eyes" x1="280" y1="420" x2="558" y2="610" gradientUnits="userSpaceOnUse">' +
          '<stop stop-color="' + AVATAR_BRAND_EYE[0] + '"/><stop offset="1" stop-color="' + AVATAR_BRAND_EYE[1] + '"/></linearGradient>';
      }
      return '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">' +
        '<defs>' +
        '<linearGradient id="bgGrad" x1="160" y1="0" x2="890" y2="1100" gradientUnits="userSpaceOnUse">' +
        '<stop stop-color="' + AVATAR_BRAND_BG[0] + '"/><stop offset="0.5" stop-color="' + AVATAR_BRAND_BG[1] + '"/><stop offset="1" stop-color="' + AVATAR_BRAND_BG[2] + '"/></linearGradient>' +
        '<linearGradient id="shellSide" x1="490" y1="315" x2="885" y2="910" gradientUnits="userSpaceOnUse">' +
        '<stop stop-color="' + s1 + '"/><stop offset="0.48" stop-color="' + s2 + '"/><stop offset="1" stop-color="' + ss + '"/></linearGradient>' +
        '<radialGradient id="shell" cx="0" cy="0" r="1" gradientTransform="translate(301 391) rotate(48) scale(762 909)" gradientUnits="userSpaceOnUse">' +
        '<stop stop-color="' + r1 + '"/><stop offset="0.48" stop-color="' + r2 + '"/><stop offset="0.83" stop-color="' + r3 + '"/><stop offset="1" stop-color="' + r4 + '"/></radialGradient>' +
        poleDefs + eyeDefs +
        '<linearGradient id="rim" x1="311" y1="295" x2="796" y2="878" gradientUnits="userSpaceOnUse">' +
        '<stop stop-color="#fff" stop-opacity="0.85"/><stop offset="1" stop-color="#fff" stop-opacity="0.04"/></linearGradient>' +
        '<filter id="robot-shadow" x="-30%" y="-30%" width="170%" height="180%">' +
        '<feDropShadow dx="8" dy="27" stdDeviation="22" flood-color="#24331f" flood-opacity="0.25"/></filter>' +
        '<clipPath id="app-mask"><path d="' + AVATAR_APP_MASK + '"/></clipPath>' +
        '</defs>' +
        '<g clip-path="url(#app-mask)">' +
        '<rect width="1024" height="1024" fill="url(#bgGrad)"/>' +
        '<g transform="rotate(8 512 540)" filter="url(#robot-shadow)">' +
        '<rect x="448" y="201" width="47" height="124" rx="23.5" fill="' + (ball === 'brand' ? 'url(#antenna)' : 'url(#pole)') + '"/>' +
        '<circle cx="471.5" cy="188" r="42" fill="' + ballFill + '"/>' +
        '<rect x="155" y="314" width="725" height="604" rx="155" fill="url(#shellSide)"/>' +
        '<rect x="116" y="292" width="720" height="604" rx="154" fill="url(#shell)"/>' +
        '<rect x="120" y="296" width="712" height="596" rx="150" stroke="url(#rim)" stroke-width="8"/>' +
        eyes + mouth +
        '</g></g>' + avatarExprDeco(expr) + '</svg>';
    }
    function avatarDataUri(svgText) { return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText); }
    // 图标编辑器文案走与面板同一套词典，国际版不残留中文
    function avatarTr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }

    // ===== 图标编辑弹窗（自定义 Daddy 图标：表情 / Daddy 色 / 天线球色）=====
    var avatarEditorState = null;
    function avatarEditorGroup(title, inner) {
      return '<div class="wbs-avatar-editor-group"><div class="wbs-avatar-editor-label">' + title + '</div>' + inner + '</div>';
    }
    function avatarShellSwatchesHtml() {
      var list = [['brand', 'Daddy 原色']].concat(AVATAR_FAMILIES.map(function (f) { return [f[0], f[1]]; }));
      return list.map(function (item) {
        var colors = avatarShellColors(item[0]);
        var name = avatarTr(item[1]);
        return '<button class="wbs-avatar-editor-swatch" type="button" data-avatar-shell="' + item[0] + '" title="' + name + '" aria-label="' + name + '" aria-pressed="false"' +
          ' style="background:linear-gradient(135deg,' + colors.radial.join(',') + ')"></button>';
      }).join('');
    }
    function avatarBallSwatchesHtml() {
      var list = [['brand', 'Daddy 原色']].concat(AVATAR_BALLS.map(function (f) { return [f[0], f[1]]; }));
      return list.map(function (item) {
        var colors = avatarBallColors(item[0]);
        var name = avatarTr(item[1]);
        return '<button class="wbs-avatar-editor-swatch" type="button" data-avatar-ball="' + item[0] + '" title="' + name + '" aria-label="' + name + '" aria-pressed="false"' +
          ' style="background:linear-gradient(160deg,' + colors.join(',') + ')"></button>';
      }).join('');
    }
    // 生成结果缩放到 96（与上传流程同一套压缩）
    function avatarShrinkImage(dataUrl, size) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = size; c.height = size;
            c.getContext('2d').drawImage(img, 0, 0, size, size);
            resolve(c.toDataURL('image/webp', 0.85));
          } catch (e) { resolve(null); }
        };
        img.onerror = function () { resolve(null); };
        img.src = dataUrl;
      });
    }
    // 程序图标走后端写入，失败不影响图标生效
    // 图标需要覆盖的位图尺寸（ICO 16~256，ICNS 128~512）
    var AVATAR_ICON_SIZES = [16, 32, 48, 64, 128, 256, 512];
    var lastAvatarIconId = ''; // 避免连点不同图标时重复写图标
    var avatarPendingPick = ''; // 图标切换弹窗打开期间的待生效项，避免 2 秒轮询把选中态拨回旧值
    // 早期库条目丢了 SVG 参数：退回用保存的位图重绘各尺寸，保证切回旧图标也能刷新图标
    function avatarPngsFromImage(src, sizes) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          var map = {};
          try {
            sizes.forEach(function (s) {
              var c = document.createElement('canvas');
              c.width = s; c.height = s;
              var ctx = c.getContext('2d');
              ctx.imageSmoothingEnabled = true;
              if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(img, 0, 0, s, s);
              map[s] = c.toDataURL('image/png');
            });
          } catch (e) { return resolve({}); }
          resolve(map);
        };
        img.onerror = function () { resolve({}); };
        img.src = src;
      });
    }
    // 用已保存的图标参数重新写程序图标：用户切回某张自定义图标时也能正常替换
    function applyAvatarIconFromMeta(meta, avatarId, src) {
      if (avatarId && avatarId === lastAvatarIconId) return;
      lastAvatarIconId = avatarId || '';
      var sizes = AVATAR_ICON_SIZES;
      if (!meta || !meta.svg) {
        if (!src) return;
        avatarPngsFromImage(src, sizes).then(function (map) {
          if (!map[256]) { if (avatarId) lastAvatarIconId = ''; return; }
          pushAvatarIcon({ avatarId: avatarId, pngs: map });
        }).catch(function () { if (avatarId) lastAvatarIconId = ''; });
        return;
      }
      Promise.all(sizes.map(function (s) { return svgToPng(meta.svg, s); })).then(function (list) {
        var map = {};
        sizes.forEach(function (s, i) { if (list[i]) map[s] = list[i]; });
        pushAvatarIcon({ svg: meta.svg, expr: meta.expr, shell: meta.shell, ball: meta.ball, avatarId: avatarId, pngs: map });
      }).catch(function () {});
    }
    // 选回出厂图标时，程序图标也跟着回出厂样式
    // options.silent 跳过成功提示，options.onSettled(ok) 在请求结束后回调，供调用方决定何时重启资源管理器
    function restoreAvatarProgramIcon(options) {
      options = options || {};
      lastAvatarIconId = '';
      return api('/api/avatar-icon/reset', { method: 'POST' })
        .then(function () {
          if (alive && !options.silent) toast('程序图标已恢复默认', false, root);
          if (options.onSettled) options.onSettled(true);
          return true;
        })
        .catch(function () {
          if (options.onSettled) options.onSettled(false);
          return false;
        });
    }
    // 删除自定义图标：先确认，删掉的若是当前程序图标就一并恢复出厂图标并刷新缓存
    function requestAvatarDelete(avatarId) {
      if (!avatarId) return;
      var wasSelected = avatarLibrary.snapshot().selected === avatarId;
      confirmAvatarDelete(wasSelected, function () { deleteAvatarIcon(avatarId, wasSelected); });
    }
    // 面板内确认弹窗：蒙版只盖住面板，颜色沿用 .wbs-modal-* 体系
    function confirmAvatarDelete(isProgramIcon, onOk) {
      if (!root || !root.isConnected) { onOk(); return; }
      if (root.querySelector('#wbs-avatar-delete-mask')) return;
      var mask = el('div', 'wbs-modal-mask wbs-modal-mask-panel');
      mask.id = 'wbs-avatar-delete-mask';
      mask.style.display = 'flex';
      var body = isProgramIcon ? '删除后无法恢复 程序图标会恢复默认 需要重启资源管理器才能刷新图标' : '删除后无法恢复';
      mask.innerHTML = '<div class="wbs-modal" role="dialog" aria-modal="true" aria-label="' + avatarTr('删除自定义图标') + '">' +
        '<div class="wbs-modal-title">' + avatarTr('删除自定义图标') + '</div>' +
        '<div class="wbs-modal-body">' + avatarTr(body) + '</div>' +
        '<div class="wbs-modal-actions">' +
        '<button class="wbs-modal-btn" type="button" data-avatar-delete-act="cancel">' + avatarTr('取消') + '</button>' +
        '<button class="wbs-modal-btn wbs-modal-danger" type="button" data-avatar-delete-act="ok">' + avatarTr('删除') + '</button>' +
        '</div></div>';
      function close() {
        document.removeEventListener('keydown', onKey, true);
        if (mask.parentNode) mask.parentNode.removeChild(mask);
      }
      function onKey(e) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        close();
      }
      mask.addEventListener('click', function (e) {
        if (e.target === mask) { close(); return; }
        var act = e.target.getAttribute && e.target.getAttribute('data-avatar-delete-act');
        if (act === 'cancel') { close(); return; }
        if (act === 'ok') { close(); onOk(); }
      });
      document.addEventListener('keydown', onKey, true);
      var panel = root.querySelector('.wbs-panel');
      (panel || root).appendChild(mask);
      var okBtn = mask.querySelector('[data-avatar-delete-act="ok"]');
      if (okBtn && okBtn.focus) okBtn.focus();
    }
    function deleteAvatarIcon(avatarId, wasSelected) {
      try { avatarLibrary.remove(avatarId); }
      catch (_) { toast('图标保存失败 请清理存储空间后重试', true, root); return; }
      avatarPendingPick = '';
      lastAvatarIconId = '';
      applyAvatar();
      api('/api/avatar-icon')
        .then(function (st) { return st; }, function () { return null; })
        .then(function (st) {
          // 取不到后端状态时按选中关系兜底：宁可多恢复一次出厂图标，也不留下指向已删条目的图标
          var config = st && st.config;
          var active = st === null ? wasSelected : !!(config && (config.avatarId ? config.avatarId === avatarId : wasSelected));
          if (!active) { if (alive) toast('图标已删除', false, root); return; }
          if (WBS_PLATFORM === 'win32') restartPending = true;
          restoreAvatarProgramIcon({ silent: true }).then(function (ok) {
            if (alive) toast(ok ? '图标已删除 程序图标已恢复默认' : '图标已删除 程序图标恢复失败', !ok, root);
            finishIconChange();
          });
        });
    }
    var ICON_HINT_KEY = 'wbsIconRestartHint';
    var restartPending = false;
    function fireExplorerRestart() {
      api('/api/avatar-icon/restart-explorer', { method: 'POST' })
        .then(function () { if (alive) toast('正在重启资源管理器 图标随后刷新', false, root); })
        .catch(function () {});
    }
    // 动作完成后才真正重启，避免图标还没写完就把资源管理器关掉
    function finishIconChange() {
      if (!restartPending) return;
      restartPending = false;
      // 等图标真正写完再重启，否则会读到旧 exe
      setTimeout(fireExplorerRestart, 1200);
    }
    // Windows 的 exe 图标缓存只能靠重建资源管理器清掉；mac/linux 没有这个问题
    // 先提示再执行：取消就什么都不做（不生成、不切换）
    function gateIconChange(onOk, onCancel) {
      if (WBS_PLATFORM !== 'win32') { onOk(); return; }
      if (localStorage.getItem(ICON_HINT_KEY) === 'off') { restartPending = true; onOk(); return; }
      if (!root || !root.isConnected) { onOk(); return; }
      // 提示已经开着就不叠第二层，把这次点击按取消处理，选中态立刻退回原值
      if (root.querySelector('#wbs-icon-gate-mask')) { if (onCancel) onCancel(); return; }
      var mask = el('div', 'wbs-modal-mask');
      mask.id = 'wbs-icon-gate-mask';
      // 挂在面板根节点内并给到最高层级：面板/悬浮机器人/小窗都在这一层，晚挂载的遮罩才能盖住它们
      mask.style.zIndex = '2147483647';
      mask.innerHTML = '<div class="wbs-modal" role="dialog" aria-modal="true" aria-label="' + avatarTr('需要重启资源管理器') + '">' +
        '<div class="wbs-modal-title">' + avatarTr('需要重启资源管理器') + '</div>' +
        '<div class="wbs-modal-body">' + avatarTr('应用后需要重建资源管理器才能刷新图标 请先关闭文件夹窗口 取消则不应用') + '</div>' +
        '<label class="wbs-icon-gate-hint"><input type="checkbox" data-hint><span>' + avatarTr('今后不再提示') + '</span></label>' +
        '<div class="wbs-modal-actions">' +
        '<button class="wbs-modal-btn" type="button" data-act="cancel">' + avatarTr('取消') + '</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-act="ok">' + avatarTr('确定') + '</button>' +
        '</div></div>';
      function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
      mask.addEventListener('click', function (ev) {
        if (ev.target === mask) { close(); return; }
        var act = ev.target && ev.target.getAttribute('data-act');
        if (!act) return;
        if (act === 'ok') {
          if (mask.querySelector('[data-hint]').checked) localStorage.setItem(ICON_HINT_KEY, 'off');
          restartPending = true;
          close();
          onOk();
          return;
        }
        close();
        if (onCancel) onCancel();
      });
      root.appendChild(mask);
      var okBtn = mask.querySelector('[data-act="ok"]');
      if (okBtn && okBtn.focus) okBtn.focus();
    }
    function pushAvatarIcon(payload) {
      api('/api/avatar-icon', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        .then(function (resp) {
          // 光栅化不可用时后端会返回 png:false，此时图标并未写入，不能提示"下次启动生效"
          if (resp && resp.png === false) {
            toast('图标已保存 程序图标暂未写入' + ((resp.note) || '客户端未以调试端口运行'), true, root);
            return;
          }
          // 后端会回报每个平台的执行细节（例如任务栏窗口没匹配到），有就照实显示
          if (resp && resp.note) {
            var failed = resp.applied && resp.applied.windows === false;
            toast('图标已保存 ' + resp.note, !!failed, root);
            return;
          }
          // 需要管理员权限时程序图标还没写进去，单独成句，不能混在已更新的那句里
          if (resp && resp.needsAdmin) {
            toast('图标已保存 程序图标需要管理员权限 以管理员身份启动后写入', true, root);
            return;
          }
          toast('图标已生效 程序图标与任务栏图标已更新 其余窗口下次启动后生效', false, root);
        })
        .catch(function (err) { toast('图标已生效 但程序图标写入失败 ' + ((err && err.message) || err), true, root); });
    }
    function openAvatarEditor() {
      if (root.querySelector('#wbs-avatar-editor-mask')) return;
      avatarEditorState = { expr: 'classic', shell: 'brand', ball: 'brand' };
      var mask = el('div', 'wbs-modal-mask');
      mask.id = 'wbs-avatar-editor-mask';
      // 与面板根节点同级并压到最高层级，避免被面板、悬浮机器人或小窗遮挡
      mask.style.zIndex = '2147483647';
      mask.innerHTML = '<div class="wbs-modal wbs-avatar-editor" role="dialog" aria-modal="true" aria-label="' + avatarTr('自定义 Daddy 图标') + '">' +
        '<div class="wbs-modal-title">' + avatarTr('自定义 Daddy 图标') + '</div>' +
        '<div class="wbs-avatar-editor-body">' +
        '<div class="wbs-avatar-editor-preview"><img data-avatar-editor-preview alt="' + avatarTr('图标预览') + '"></div>' +
        avatarEditorGroup(avatarTr('表情'), '<div class="wbs-avatar-editor-grid" data-avatar-editor-faces></div>') +
        avatarEditorGroup(avatarTr('Daddy 色'), '<div class="wbs-avatar-editor-grid is-swatches">' + avatarShellSwatchesHtml() + '</div>') +
        avatarEditorGroup(avatarTr('天线球色'), '<div class="wbs-avatar-editor-grid is-swatches">' + avatarBallSwatchesHtml() + '</div>') +
        '</div>' +
        '<div class="wbs-modal-actions">' +
        '<button class="wbs-modal-btn" type="button" data-avatar-editor-cancel>' + avatarTr('取消') + '</button>' +
        '<button class="wbs-modal-btn" type="button" data-avatar-editor-reset>' + avatarTr('重置') + '</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-avatar-editor-create>' + avatarTr('生成图标') + '</button>' +
        '</div></div>';
      root.appendChild(mask);
      var preview = mask.querySelector('[data-avatar-editor-preview]');
      var faces = mask.querySelector('[data-avatar-editor-faces]');
      var createBtn = mask.querySelector('[data-avatar-editor-create]');
      function currentSvg() { return buildAvatarSvg(avatarEditorState.expr, avatarEditorState.shell, avatarEditorState.ball); }
      function renderFaces() {
        // 首次构建整排；之后换配色只更新缩略图 src，不重建 DOM，避免图片重新解码造成闪烁
        if (!faces.dataset.built) {
          faces.innerHTML = AVATAR_EXPRS.map(function (item) {
            var name = avatarTr(item[1]);
            return '<button class="wbs-avatar-editor-face' + (item[0] === avatarEditorState.expr ? ' is-active' : '') + '" type="button" data-avatar-expr="' + item[0] + '"' +
              ' title="' + name + '" aria-label="' + name + '" aria-pressed="' + (item[0] === avatarEditorState.expr ? 'true' : 'false') + '">' +
              '<img src="' + avatarDataUri(buildAvatarSvg(item[0], avatarEditorState.shell, avatarEditorState.ball)) + '" alt="' + name + '"><span>' + name + '</span></button>';
          }).join('');
          faces.dataset.built = '1';
          return;
        }
        faces.querySelectorAll('[data-avatar-expr]').forEach(function (b) {
          var img = b.querySelector('img');
          if (img) img.src = avatarDataUri(buildAvatarSvg(b.getAttribute('data-avatar-expr'), avatarEditorState.shell, avatarEditorState.ball));
        });
      }
      function syncPreview() {
        preview.src = avatarDataUri(currentSvg());
        // 预览外圈跟着外壳色走，换色时整块预览一起变，不只是一张图在闪
        try {
          var tint = avatarShellColors(avatarEditorState.shell).side[0];
          preview.style.background = 'radial-gradient(120% 100% at 50% 0%,' + tint + '2e,rgba(23,24,29,0) 70%),#17181d';
        } catch (_) {}
        if (preview.animate) {
          try {
            var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!reduced) {
              preview.animate([{ opacity: .4, transform: 'scale(.97)' }, { opacity: 1, transform: 'scale(1)' }],
                { duration: 200, easing: 'cubic-bezier(.2,.8,.3,1)' });
            }
          } catch (_) {}
        }
      }
      function syncActive() {
        mask.querySelectorAll('[data-avatar-expr]').forEach(function (b) { var on = b.getAttribute('data-avatar-expr') === avatarEditorState.expr; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
        mask.querySelectorAll('[data-avatar-shell]').forEach(function (b) { var on = b.getAttribute('data-avatar-shell') === avatarEditorState.shell; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
        mask.querySelectorAll('[data-avatar-ball]').forEach(function (b) { var on = b.getAttribute('data-avatar-ball') === avatarEditorState.ball; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      }
      function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeEditor(); } }
      function closeEditor() {
        document.removeEventListener('keydown', onKey, true);
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        avatarEditorState = null;
      }
      function createAvatar() {
        var svgText = currentSvg();
        var payload = { svg: svgText, expr: avatarEditorState.expr, shell: avatarEditorState.shell, ball: avatarEditorState.ball };
        // 先提示再生成：取消就完全不产出
        gateIconChange(function () { doCreateAvatar(payload); });
      }
      function doCreateAvatar(payload) {
        var svgText = payload.svg;
        createBtn.disabled = true;
        createBtn.setAttribute('aria-busy', 'true');
        createBtn.textContent = avatarTr('生成中');
        // 面板自己就能把 SVG 画成位图，这里一次性把各尺寸 PNG 画好随请求带上；
        // 后端不必再依赖调试端口光栅化，图标写入在非调试启动下也能成功。
        Promise.all(AVATAR_ICON_SIZES.map(function (s) { return svgToPng(svgText, s); })).then(function (list) {
          var map = {};
          AVATAR_ICON_SIZES.forEach(function (s, i) { if (list[i]) map[s] = list[i]; });
          payload.pngs = map;
          return list[AVATAR_ICON_SIZES.indexOf(256)];
        }).then(function (png) {
          if (!png) throw new Error('生成失败');
          return avatarShrinkImage(png, 96);
        }).then(function (thumb) {
          if (!alive) return;
          // 图标库只收 png/jpeg/webp，这里落 96 的 webp 并自动选中
          if (!thumb) throw new Error('生成失败');
          payload.avatarId = avatarLibrary.add(thumb, { svg: svgText, expr: payload.expr, shell: payload.shell, ball: payload.ball });
          lastAvatarIconId = payload.avatarId;
          applyAvatar();
          toast('图标已生成 已设为当前图标', false, root);
          closeEditor();
          pushAvatarIcon(payload);
          finishIconChange(); // 生成完成后才重启资源管理器
        }).catch(function (e2) {
          if (!alive) return;
          toast('图标生成失败 ' + ((e2 && e2.message) || e2), true, root);
          createBtn.disabled = false;
          createBtn.removeAttribute('aria-busy');
          createBtn.textContent = avatarTr('生成图标');
        });
      }
      mask.addEventListener('click', function (e) {
        var t = e.target;
        var exprBtn = t.closest ? t.closest('[data-avatar-expr]') : null;
        if (exprBtn) {
          avatarEditorState.expr = exprBtn.getAttribute('data-avatar-expr');
          syncActive(); syncPreview(); return;
        }
        var shellBtn = t.closest ? t.closest('[data-avatar-shell]') : null;
        if (shellBtn) {
          avatarEditorState.shell = shellBtn.getAttribute('data-avatar-shell');
          renderFaces(); syncActive(); syncPreview(); return;
        }
        var ballBtn = t.closest ? t.closest('[data-avatar-ball]') : null;
        if (ballBtn) {
          avatarEditorState.ball = ballBtn.getAttribute('data-avatar-ball');
          renderFaces(); syncActive(); syncPreview(); return;
        }
        if (t.closest && t.closest('[data-avatar-editor-cancel]')) { closeEditor(); return; }
        if (t.closest && t.closest('[data-avatar-editor-reset]')) {
          // 重置只回弹窗状态，不发请求
          avatarEditorState = { expr: 'classic', shell: 'brand', ball: 'brand' };
          renderFaces(); syncActive(); syncPreview(); return;
        }
        if (t.closest && t.closest('[data-avatar-editor-create]')) { createAvatar(); return; }
        if (t === mask) closeEditor();
      });
      document.addEventListener('keydown', onKey, true);
      renderFaces();
      syncActive();
      syncPreview();
    }

    // 图标卡只负责程序与任务栏图标：用户头像属于宿主账号，这里一律不碰。
    // 按 CAPS.programIcon 判定，不跟随 nativeComposer——CodeDaddy 也有自己的启动器与任务栏图标。
    function applyAvatar() {
      if (CAPS.programIcon === false || !avatarLibrary) return;
      // 旧版本把选中的图标写到过左下角头像，热更新后要把那些节点与内联样式还原；只在首次进来时扫一遍，不跟着轮询跑
      if (!restoredOldAvatarDom) {
        restoredOldAvatarDom = true;
        restoreAvatarDom();
      }
      var saved = avatarLibrary.snapshot();
      var customList = root.querySelector('#wbs-avatar-custom-list');
      if (customList) {
        var signature = saved.items.map(function (item) { return item.id; }).join(',');
        if (customList.getAttribute('data-items') !== signature) {
          customList.innerHTML = saved.items.map(function (item) {
            return '<div class="wbs-avatar-custom"><label class="wbs-avatar-option" title="自定义图标"><input type="radio" name="wbs-avatar-preset" value="' + escAttr(item.id) + '"><img data-avatar-image="' + escAttr(item.id) + '" src="' + escAttr(item.src) + '" alt="自定义图标"><span>自定义</span></label>' +
              '<button class="wbs-avatar-delete" type="button" data-avatar-delete="' + escAttr(item.id) + '" title="删除图标" aria-label="删除图标"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg></button></div>';
          }).join('');
          customList.setAttribute('data-items', signature);
        }
      }
      // 列表重建或宿主重渲染后，选中环与出厂缩略图都要重新贴合当前选择
      root.querySelectorAll('input[name="wbs-avatar-preset"]').forEach(function (input) {
        // 弹窗还没关时库里是旧值，选中态先跟着待切换项走，用户点哪格就停在哪格
        input.checked = input.value === (avatarPendingPick || saved.selected);
        var image = input.parentNode.querySelector('img');
        var src = input.value === 'workdaddy' ? WBS_AVATAR_LOGO : null;
        if (src && image && image.getAttribute('src') !== src) image.src = src;
      });
    }

    // 图标上传按钮/文件输入位于主题 pane（构建后由 wireThemePane 事件委托处理）
    // 定时保持：宿主重渲染会重建图标选项，2s 重放一次选中态与缩略图（无条件运行，不依赖按钮）
    avatarTimer = setBuildInterval(applyAvatar, 2000);
    setBuildTimeout(applyAvatar, 800);

