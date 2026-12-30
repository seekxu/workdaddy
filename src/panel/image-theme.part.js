    // ===== 自定义图片生成皮肤（WBSS 方案：压缩 webp + HSL 取色 -> theme.json + 背景图）=====
    // 上传按钮/文件输入位于主题 pane（构建后由 wireThemePane 事件委托处理）
    // 替换当前主题背景图（保持主题配色不变，不再生成新主题——避免 reload 后被"切回最早背景图"）
    function replaceThemeBg(dataUrl) {
      var img = new Image();
      img.onload = function () {
        try {
          var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
          var full = document.createElement('canvas');
          full.width = Math.round(img.width * scale);
          full.height = Math.round(img.height * scale);
          full.getContext('2d').drawImage(img, 0, 0, full.width, full.height);
          var compressed = full.toDataURL('image/webp', 0.82);
          // 先存入自定义壁纸库（多张），拿到文件名后再应用到当前主题
          api('/api/custom-wallpapers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dataUrl: compressed }),
          }).then(function (up) {
            if (!up || !up.ok) throw new Error((up && up.error) || '上传壁纸失败');
            var name = up.name;
            // 目标主题：当前选中的主题；若是 default 则用内置默认深色主题 nebula
            var target = themeSelectValue();
            return api('/api/theme-bg', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: target, custom: name }),
            }).then(function (d) {
              if (!d || !d.ok) throw new Error((d && d.error) || '替换背景图失败');
              toast('已添加并应用自定义壁纸', false, root);
              loadThemes();
              loadWallpaperRotation();
              // 刷新自定义壁纸网格（含选中态）与当前壁纸高亮
              loadWallpapers(true);
            });
          }).catch(function (e) {
            toast('替换背景图失败: ' + (e.message || e), true, root);
          });
        } catch (e) {
          toast('图片处理失败: ' + String(e).slice(0, 60), true, root);
        }
      };
      img.onerror = function () { toast('图片读取失败', true, root); };
      img.src = dataUrl;
    }
    function hexOf(r, g, b) {
      return '#' + [r, g, b].map(function (v) { return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); }).join('');
    }
    function mixArr(a, b, t) { return a.map(function (v, i) { return v + (b[i] - v) * t; }); }
    function extractPalette(canvas) {
      var ctx = canvas.getContext('2d');
      var px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      var buckets = new Map();
      var lumSum = 0, count = 0;
      for (var i = 0; i < px.length; i += 4) {
        var r = px[i], g = px[i + 1], b = px[i + 2];
        var max = Math.max(r, g, b), min = Math.min(r, g, b);
        var lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumSum += lum; count += 1;
        var sat = max === 0 ? 0 : (max - min) / max;
        if (sat < 0.18 || lum < 24 || lum > 245) continue;
        var d = max - min || 1;
        var h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        var bucket = Math.round(h) % 6 * 2 + (sat > 0.55 ? 1 : 0);
        var entry = buckets.get(bucket) || { w: 0, r: 0, g: 0, b: 0, h: h * 60 };
        var weight = sat * sat;
        entry.w += weight; entry.r += r * weight; entry.g += g * weight; entry.b += b * weight;
        buckets.set(bucket, entry);
      }
      var avgLum = count ? lumSum / count : 128;
      var ranked = Array.from(buckets.values()).sort(function (a, b2) { return b2.w - a.w; })
        .map(function (e) { return { rgb: [e.r / e.w, e.g / e.w, e.b / e.w], h: e.h, w: e.w }; });
      var accent = ranked[0] ? ranked[0].rgb : [36, 201, 215];
      var second = null;
      for (var k = 0; k < ranked.length; k++) {
        if (Math.abs(ranked[k].h - (ranked[0] ? ranked[0].h : 0)) > 50) { second = ranked[k].rgb; break; }
      }
      second = second || mixArr(accent, [255, 255, 255], 0.35);
      var light = avgLum > 128;
      var surface = light ? mixArr(accent, [252, 252, 255], 0.92) : mixArr(accent, [12, 12, 18], 0.86);
      var text = light ? mixArr(accent, [16, 24, 40], 0.82) : mixArr(accent, [244, 246, 252], 0.85);
      return { accent: hexOf.apply(null, accent), secondary: hexOf.apply(null, second), surface: hexOf.apply(null, surface), text: hexOf.apply(null, text) };
    }
    function imageToTheme(dataUrl, name) {
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
          try {
            // 压缩到最长边 1600，webp 0.8
            var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
            var full = document.createElement('canvas');
            full.width = Math.round(img.width * scale);
            full.height = Math.round(img.height * scale);
            full.getContext('2d').drawImage(img, 0, 0, full.width, full.height);
            var sample = document.createElement('canvas');
            sample.width = 48; sample.height = Math.max(1, Math.round(48 * img.height / img.width));
            sample.getContext('2d').drawImage(img, 0, 0, sample.width, sample.height);
            var palette = extractPalette(sample);
            var compressed = full.toDataURL('image/webp', 0.8);
            var dark = !palette.surface || (function () {
              var m = /^#([0-9a-f]{6})$/i.exec(palette.surface);
              if (!m) return false;
              var v = parseInt(m[1], 16);
              return (0.299 * ((v >> 16) & 255) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255)) <= 140;
            })();
            // 生成主题（全量变量：以官方浅/深色板为基 + 提取色覆盖核心变量）
            // 注意：上传图片与保存主题必须用同一个 id，否则图片目录与主题文件对不上（背景图加载失败）
            var themeId = 'custom-' + Date.now().toString(36);
            api('/api/theme-image', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: themeId, dataUrl: compressed }),
            }).then(function (up) {
              if (!up || !up.ok) throw new Error((up && up.error) || '上传图片失败');
              var id = themeId;
              var surface = palette.surface, accent = palette.accent, text = palette.text;
              var bgVar = dark ? '#121016' : '#f7f7f9';
              var fgVar = dark ? '#e8e8ea' : '#1f1f1f';
              var colors = {};
              ['--wb-bg-primary', '--wb-bg-secondary', '--wb-bg-popover', '--wb-bg-modal', '--wb-bg-card', '--wb-bg-content',
               '--wb-main-area-background', '--wb-home-bg-secondary', '--wb-home-composer-card-bg',
               '--vscode-editor-background', '--vscode-panel-background', '--vscode-tab-activeBackground',
               '--vscode-sideBar-background', '--vscode-activityBar-background', '--vscode-editorGroupHeader-tabsBackground',
               '--cb-colleagues-dashboard-bg', '--wb-sidebar-bg', '--wb-home-bg-primary'].forEach(function (k) {
                colors[k] = dark ? (k.indexOf('sidebar') >= 0 ? '#16131f' : '#121016') : (k.indexOf('sidebar') >= 0 ? '#ece7f4' : '#f7f7f9');
              });
              ['--wb-text-strong', '--wb-color-text-primary', '--wb-color-text-solid', '--wb-voice-input-text-primary',
               '--vscode-editor-foreground', '--vscode-sideBar-foreground', '--vscode-activityBar-foreground', '--vscode-foreground'].forEach(function (k) {
                colors[k] = fgVar;
              });
              colors['--wb-color-text-secondary'] = dark ? 'rgba(232,232,234,0.7)' : 'rgba(31,31,31,0.7)';
              colors['--wb-border-default'] = dark ? 'rgba(232,232,234,0.14)' : 'rgba(31,31,31,0.12)';
              colors['--wb-border-strong'] = dark ? '#2c2c33' : '#e2e2e2';
              colors['--wb-border-subtle'] = dark ? '#1e1e24' : '#e9e9ec';
              colors['--wb-button-primary-bg'] = accent;
              colors['--wb-button-primary-fg'] = (function () {
                var m = /^#([0-9a-f]{6})$/i.exec(accent);
                if (!m) return '#fff';
                var v = parseInt(m[1], 16);
                return (0.299 * ((v >> 16) & 255) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255)) > 150 ? '#1a1a1a' : '#ffffff';
              })();
              colors['--wb-button-primary-bg-hover'] = accent;
              colors['--wb-status-success'] = '#2ee59d'; colors['--wb-status-warning'] = '#ffb03a';
              colors['--wb-status-error'] = '#ff6b6b'; colors['--wb-status-info'] = '#3fd6c0';
              return api('/api/theme-save', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: id, name: name || '我的图片皮肤', author: 'wbs', dark: dark, image: 'background.webp', colors: colors }),
              }).then(function (sv) {
                if (!sv || !sv.ok) throw new Error((sv && sv.error) || '保存主题失败');
                loadThemes();

                return applyTheme(id);
              });
            }).then(function (r) {
              toast('已用图片生成皮肤并应用', false, root);
              resolve(r);
            }).catch(function (e) {
              toast('生成皮肤失败: ' + (e.message || e), true, root);
              reject(e);
            });
          } catch (e) { reject(e); }
        };
        img.onerror = function () { reject(new Error('图片读取失败')); };
        img.src = dataUrl;
      });
    }
