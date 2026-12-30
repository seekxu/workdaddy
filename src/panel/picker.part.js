    // ===== 元素检查（隐藏入口，实现抽离在 picker-internal.js，git 不跟踪）=====
    // 连续点击面板标题 5 次 → 在标题右侧显示「🔍 拾取」按钮；点击进入拾取模式。
    // 实现代码在 picker-internal.js（daemon 拼注入脚本时若有该文件则注入，定义 window.__wbsStartPicked）；
    // 他人环境没有该文件 → 按钮点击时 __wbsStartPicked 不存在 → toast 报错即可，不影响其他功能。
    var piTitle = root.querySelector('#wbs-title');
    var piPickBtn = root.querySelector('#wbs-pick-btn');
    if (WDD_STANDALONE && piPickBtn) { piPickBtn.remove(); piPickBtn = null; }
    if (!WDD_STANDALONE && piTitle) {
      var brandClicks = createBrandClickAction({
        setTimeout: setBuildTimeout, clearTimeout: function (id) { clearTimeout(id); },
        openWebsite: function () {
          api('/api/open-url', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/seekxu/workdaddy' })
          }).catch(function (e) { toast('打开项目主页失败: ' + (e.message || e), true, root); });
        },
        unlockDebug: function () {
          hiddenToolsUnlocked = true;
          if (piPickBtn) piPickBtn.style.display = '';
          var monitorLogCard = aboutPane && aboutPane.querySelector('#wbs-monitor-log-card');
          if (monitorLogCard) monitorLogCard.style.display = '';
          try { toast('隐藏工具已呼出', false, root); } catch (_) {}
        },
      });
      listen(piTitle, 'click', function (event) { event.preventDefault(); brandClicks.click(); });
      registerDisposer(brandClicks.destroy);
    }
    if (!WDD_STANDALONE && piPickBtn) {
      piPickBtn.addEventListener('click', function () {
        if (typeof window.__wbsStartPicked === 'function') {
          window.__wbsStartPicked();
        } else {
          toast('元素检查不可用 内部模块未加载', true, root);
        }
      });
    }

