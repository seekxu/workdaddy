    // ===== 主题系统：WorkDaddy 换肤 / CodeBuddy 官方外观切换 =====
    // 主题 = CSS 变量覆盖（--wb-* / --dc-*），daemon 通过 CDP 注入 <style>。
    // WorkDaddy 提供浅色 深色 毛玻璃与六套主题样式外观并共用主题接管；CodeBuddy 提供跟随系统与官方浅色/深色。
    // __wbsThemeStateBlockStart
    // 可选外观只看「主题是否由宿主接管」：不接管（IDE 宿主）时只有跟随系统与官方深浅色。
    var THEME_STYLE_IDS = ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax'];
    var THEME_PALETTE_IDS = ['classic'].concat(THEME_STYLE_IDS);
    var ALLOWED_THEMES = (function () {
      var palettes = [];
      var lightDark = [];
      for (var i = 0; i < THEME_STYLE_IDS.length; i++) {
        palettes.push(THEME_STYLE_IDS[i] + '-light', THEME_STYLE_IDS[i] + '-dark', THEME_STYLE_IDS[i] + '-system');
        lightDark.push(THEME_STYLE_IDS[i] + '-light', THEME_STYLE_IDS[i] + '-dark');
      }
      if (WDD_STANDALONE) return ['default', 'dark', 'nebula'].concat(lightDark);
      return ['system', 'default', 'dark', 'nebula'].concat(palettes);
    })();
    var THEME_PENDING_KEY = 'workdaddy.theme.pending.' + PROFILE_ID;
    // 旧版本记号迁移：护眼绿与赛博紫已由六套主题样式外观替换，旧单记号落到对应深浅版本。
    function normalizeThemeChoice(id) {
      if (id === 'eye-care') return 'codex-light';
      if (id === 'cyber-purple') return 'gemini-dark';
      if (id === 'codex') return 'codex-light';
      if (id === 'claude') return 'claude-light';
      if (id === 'kimi') return 'kimi-light';
      if (id === 'gemini') return 'gemini-dark';
      if (id === 'deepseek') return 'deepseek-dark';
      if (id === 'minimax') return 'minimax-dark';
      return id;
    }
    function themeParts(id) {
      id = normalizeThemeChoice(id);
      if (id === 'default') return { mode: 'light', style: 'classic' };
      if (id === 'dark') return { mode: 'dark', style: 'classic' };
      if (id === 'system') return { mode: 'system', style: 'classic' };
      if (id === 'nebula') return { mode: 'nebula', style: 'classic' };
      var match = /^([a-z0-9-]+)-(light|dark|system)$/.exec(id || '');
      if (match && THEME_STYLE_IDS.indexOf(match[1]) >= 0) return { mode: match[2], style: match[1] };
      return { mode: 'light', style: 'classic' };
    }
    function composeThemeId(mode, style) {
      if (mode === 'nebula') return 'nebula';
      if (mode === 'default') mode = 'light';
      var hasStyle = THEME_STYLE_IDS.indexOf(style) >= 0;
      if (!hasStyle) {
        if (mode === 'dark') return 'dark';
        if (mode === 'system') return 'system';
        return 'default';
      }
      if (mode === 'system') return style + '-system';
      if (mode === 'dark') return style + '-dark';
      return style + '-light';
    }
    function currentAppearanceDark() {
      try {
        var html = document.documentElement;
        var themeId = String(html.getAttribute('data-wbs-theme-id') || '');
        if (themeId === 'dark' || themeId === 'nebula' || /-dark$/.test(themeId)) return true;
        if (themeId === 'default' || /-light$/.test(themeId)) return false;
        if (String(html.getAttribute('data-theme') || '') === 'dark') return true;
        if (/\bcb-dark\b/.test(String(html.className || ''))) return true;
      } catch (_) {}
      return false;
    }
    var THEME_STYLE_LABELS = { codex: '翡翠绿', gemini: '紫色', claude: '暖陶', deepseek: '鲸蓝', kimi: '银灰', minimax: '绯橙' };
    var THEME_MODE_LABELS = { 'default': '浅色', light: '浅色', dark: '深色', system: '跟随系统', nebula: '毛玻璃' };
    var THEME_RETRY_BASE_MS = 1000;
    var THEME_RETRY_MAX_MS = 15000;
    var THEME_SYNC_INTERVAL_MS = 5000;
    var THEME_APPLY_FEEDBACK_MS = 8000;
    var currentThemeId = 'default';
    var themeSelectionSerial = 0;
    var themeRefreshSerial = 0;
    var themeLoadInFlight = null;
    var themeApplyInFlight = null;
    var themeQueuedThemeId = null;
    var themeDesiredThemeId = null;
    var themePendingThemeId = null;
    var themePendingPersisted = false;
    var themeSavedThemeId = null;
    var themeAppliedThemeId = null;
    var themeRetryTimer = null;
    var themeRetryDelay = THEME_RETRY_BASE_MS;
    var themeSyncTimer = null;
    var themeStatus = 'unknown';
    var themeToastPending = false;

    function themeDisplayName(id) {
      id = normalizeThemeChoice(id);
      if (id === 'default') return wbsTranslateString('浅色', WBS_LANGUAGE);
      if (id === 'dark') return wbsTranslateString('深色', WBS_LANGUAGE);
      if (id === 'system') return wbsTranslateString('跟随系统', WBS_LANGUAGE);
      if (id === 'nebula') return wbsTranslateString('毛玻璃', WBS_LANGUAGE);
      var match = /^([a-z0-9-]+)-(light|dark|system)$/.exec(id || '');
      if (match && THEME_STYLE_LABELS[match[1]]) {
        return wbsTranslateString(THEME_STYLE_LABELS[match[1]], WBS_LANGUAGE) + ' ' +
          wbsTranslateString(THEME_MODE_LABELS[match[2]] || match[2], WBS_LANGUAGE);
      }
      return wbsTranslateString('自定义', WBS_LANGUAGE);
    }
    function themeText(template, id) {
      return wbsTranslateString(template, WBS_LANGUAGE).replace('{name}', themeDisplayName(id));
    }
    function renderThemeStatus(state, id) {
      var el = themePane && themePane.querySelector('#wbs-theme-status');
      if (!el) return;
      var text = '';
      if (state === 'applying') text = wbsTranslateString('正在应用主题', WBS_LANGUAGE);
      else if (state === 'applied') text = themeText('已应用主题 {name}', id || currentThemeId);
      else if (state === 'saved') text = themeText(themePendingPersisted ? '已保存主题 {name} 未应用 等待 CDP 恢复' : '已选择主题 {name} 未应用 等待 CDP 恢复', id || currentThemeId);
      else if (state === 'saved-error') text = themeText('已保存主题 {name} 但应用失败 请重试', id || currentThemeId);
      else if (state === 'error') text = wbsTranslateString('主题应用失败 请重试', WBS_LANGUAGE);
      el.textContent = text;
      el.setAttribute('data-state', state);
    }
    function setThemeStatus(state, id) {
      themeStatus = state;
      renderThemeStatus(state, id);
    }
    function syncThemeSelection(id) {
      id = normalizeThemeChoice(id);
      currentThemeId = ALLOWED_THEMES.indexOf(id) >= 0 ? id : 'default';
      if (typeof syncGlassComposerTriggerBackgrounds === 'function') syncGlassComposerTriggerBackgrounds();
      if (themePane) {
        var paletteSeg = themePane.querySelector ? themePane.querySelector('#wbs-theme-palette-seg') : null;
        var parts = themeParts(currentThemeId);
        themePane.querySelectorAll('#wbs-theme-seg input[name="wbs-theme"], #wbs-theme-seg input[name="wbs-theme-style"]').forEach(function (input) {
          var on = paletteSeg
            ? (input.name === 'wbs-theme-style' ? input.value === parts.style : input.value === parts.mode)
            : input.value === currentThemeId;
          input.checked = on;
          var label = input.closest ? input.closest('.wbs-theme-opt') : null;
          if (label && label.classList) label.classList.toggle('active', on);
        });
      }
      syncWallpaperCardVisibility(currentThemeId);
    }
    function readPendingThemeId() {
      try {
        var saved = JSON.parse(localStorage.getItem(THEME_PENDING_KEY) || 'null');
        var id = normalizeThemeChoice(saved && saved.id);
        if (ALLOWED_THEMES.indexOf(id) >= 0) return id;
      } catch (_) {}
      return null;
    }
    function persistPendingTheme(id) {
      themePendingThemeId = id;
      try {
        localStorage.setItem(THEME_PENDING_KEY, JSON.stringify({ id: id, at: Date.now() }));
        themePendingPersisted = true;
      } catch (_) { themePendingPersisted = false; }
    }
    function clearPendingTheme() {
      themePendingThemeId = null;
      themePendingPersisted = false;
      try { localStorage.removeItem(THEME_PENDING_KEY); } catch (_) {}
      if (themeRetryTimer) { clearTimeout(themeRetryTimer); themeRetryTimer = null; }
      if (themeSyncTimer) { clearInterval(themeSyncTimer); themeSyncTimer = null; }
      themeRetryDelay = THEME_RETRY_BASE_MS;
    }
    function ensureThemeSyncTimer() {
      if (themeSyncTimer || !themePendingThemeId) return;
      themeSyncTimer = setBuildInterval(refreshThemeStatus, THEME_SYNC_INTERVAL_MS);
    }
    function scheduleThemeRetry(delay) {
      if (!themePendingThemeId || themeApplyInFlight || themeRetryTimer) return;
      var wait = Math.max(0, Number(delay) || 0);
      themeRetryTimer = setBuildTimeout(function () {
        themeRetryTimer = null;
        if (!themePendingThemeId || themeApplyInFlight) return;
        themeDesiredThemeId = themePendingThemeId;
        syncThemeSelection(themePendingThemeId);
        drainThemeApplies();
      }, wait);
      if (wait > 0) themeRetryDelay = Math.min(THEME_RETRY_MAX_MS, Math.max(THEME_RETRY_BASE_MS, wait * 2));
      ensureThemeSyncTimer();
    }
    function themeApplyWasApplied(info, id) {
      if (!info || info.cancelled) return false;
      if (info.state) return info.state === 'applied' && info.applied !== false;
      if (info.applied === true) return true;
      if (info.applied === false) {
        if (info.reason || info.retryable || info.state === 'saved') return false;
        // 旧 daemon 用 applied=false 表示“恢复官方浅色、没有自定义 CSS”，这仍是成功应用。
        if (id === 'default' && typeof info.dark === 'boolean') return true;
        if (info.unchanged === true && info.system === true) return true;
      }
      return false;
    }
    function themeErrorPayload(error) {
      return error && error.payload && typeof error.payload === 'object' ? error.payload : null;
    }
    function themeWasSuperseded(error) {
      var payload = themeErrorPayload(error);
      if (payload && (payload.code === 'THEME_SUPERSEDED' || payload.reason === 'superseded')) return true;
      return /已被后续操作取消/.test(String((payload && payload.error) || (error && error.message) || ''));
    }
    function isRecoverableThemeError(error) {
      var payload = themeErrorPayload(error);
      if (payload && payload.retryable === false) return false;
      if (payload && (payload.retryable === true || payload.code === 'CDP_UNAVAILABLE' || payload.reason === 'cdp-unavailable' || payload.reason === 'navigation' || payload.reason === 'cdp-reconnecting')) return true;
      var text = String((payload && (payload.error || payload.message || payload.reason)) || (error && error.message) || '');
      return /CDP|WebSocket|socket|connection|connect|Execution context|context was destroyed|Cannot find context|Promise was collected|navigation|navigat|页面.*(?:加载|导航)|本地 API (?:尚未连接|请求超时)|Failed to fetch|NetworkError|ERR_CONNECTION/i.test(text);
    }
    function clearThemePendingToast() {
      if (!themeToastPending) return;
      themeToastPending = false;
      dismissToast('wbs-theme-cdp-pending');
    }
    function showThemePendingToast() {
      if (themeToastPending) return;
      themeToastPending = true;
      toast(themePendingPersisted ? '主题已保存 CDP 未连接 恢复后将自动应用' : '主题将在 CDP 恢复后自动应用', true, root, undefined, 'wbs-theme-cdp-pending');
    }
    function showThemeAppliedToast(id, info) {
      if (id === 'system') {
        toast(themeText('已跟随系统 当前使用 {name}外观', info && info.resolved === 'dark' ? 'dark' : 'default'), false, root);
      } else if (/-system$/.test(id)) {
        var resolved = (info && typeof info.resolved === 'string' && info.resolved) ||
          (currentAppearanceDark() ? id.replace(/-system$/, '-dark') : id.replace(/-system$/, '-light'));
        toast(themeText('已跟随系统 当前使用 {name}外观', resolved), false, root);
      } else {
        toast(themeText('已应用主题 {name}', id), false, root);
      }
    }
    function markThemeApplied(id, notify, info) {
      var changed = themeAppliedThemeId !== id || themeStatus !== 'applied';
      themeSavedThemeId = id;
      themeAppliedThemeId = id;
      themeDesiredThemeId = null;
      clearPendingTheme();
      clearThemePendingToast();
      setThemeStatus('applied', id);
      if (notify && changed) showThemeAppliedToast(id, info);
    }
    function completeThemeApply(request, info) {
      var id = request.id;
      themeSavedThemeId = id;
      if (themeApplyWasApplied(info, id)) {
        markThemeApplied(id, true, info);
        return;
      }
      persistPendingTheme(id);
      themeDesiredThemeId = id;
      var retryable = !!info && info.retryable !== false && (info.retryable === true || info.pending === true || info.state === 'saved' || isRecoverableThemeError({ message: info && info.reason }));
      if (retryable) {
        setThemeStatus('saved', id);
        showThemePendingToast();
      } else {
        setThemeStatus('saved-error', id);
        clearThemePendingToast();
        toast('主题已保存 但应用失败 请重试', true, root);
      }
    }
    function failThemeApply(request, error) {
      var payload = themeErrorPayload(error);
      var saved = !!(payload && payload.saved === true);
      var recoverable = isRecoverableThemeError(error);
      if (saved || recoverable) {
        if (saved) themeSavedThemeId = request.id;
        persistPendingTheme(request.id);
        themeDesiredThemeId = request.id;
        if (recoverable) {
          setThemeStatus('saved', request.id);
          showThemePendingToast();
        } else {
          setThemeStatus('saved-error', request.id);
          clearThemePendingToast();
          toast('主题已保存 但应用失败 请重试', true, root);
        }
        return;
      }
      themeDesiredThemeId = null;
      themeQueuedThemeId = null;
      clearPendingTheme();
      clearThemePendingToast();
      syncThemeSelection(themeAppliedThemeId || themeSavedThemeId || 'default');
      setThemeStatus('error', currentThemeId);
      toast('主题应用失败 请重试', true, root);
    }
    function drainThemeApplies() {
      if (themeApplyInFlight) return;
      var id = themeQueuedThemeId || themeDesiredThemeId;
      if (!id) return;
      if (themeAppliedThemeId === id && !themePendingThemeId) {
        themeDesiredThemeId = null;
        setThemeStatus('applied', id);
        return;
      }
      themeQueuedThemeId = null;
      var request = { id: id, serial: themeSelectionSerial };
      themeApplyInFlight = request;
      setThemeStatus('applying', id);
      request.feedbackTimer = setBuildTimeout(function () {
        if (themeApplyInFlight !== request || request.serial !== themeSelectionSerial) return;
        setThemeStatus('saved', id);
        showThemePendingToast();
      }, THEME_APPLY_FEEDBACK_MS);
      applyTheme(id).then(function (info) {
        if (themeApplyWasApplied(info, id)) {
          themeSavedThemeId = id;
          themeAppliedThemeId = id;
        }
        if (request.serial !== themeSelectionSerial) {
          if (themeDesiredThemeId === id) completeThemeApply(request, info);
          return;
        }
        completeThemeApply(request, info);
      }).catch(function (error) {
        if (request.serial !== themeSelectionSerial) {
          if (themeDesiredThemeId === id) {
            if (themeWasSuperseded(error)) {
              themeDesiredThemeId = null;
              clearPendingTheme();
              loadThemes();
            } else {
              failThemeApply(request, error);
            }
          }
          return;
        }
        if (themeWasSuperseded(error)) {
          // 旧请求被后续操作取代属于正常竞态：立即回到已应用（或默认）主题，
          // 再静默刷新服务端状态，不能停留在用户刚点选但已被取消的主题上。
          themeDesiredThemeId = null;
          themeQueuedThemeId = null;
          clearPendingTheme();
          clearThemePendingToast();
          syncThemeSelection(themeAppliedThemeId || themeSavedThemeId || 'default');
          setThemeStatus('unknown', currentThemeId);
          loadThemes();
          return;
        }
        failThemeApply(request, error);
      }).finally(function () {
        if (request.feedbackTimer) clearTimeout(request.feedbackTimer);
        if (themeApplyInFlight === request) themeApplyInFlight = null;
        if (themeQueuedThemeId || (themeDesiredThemeId && themeDesiredThemeId !== id)) drainThemeApplies();
        else if (themePendingThemeId) scheduleThemeRetry(themeRetryDelay);
      });
    }
    function loadThemes() {
      if (themeLoadInFlight) return themeLoadInFlight;
      var serial = ++themeRefreshSerial;
      var selectionSerial = themeSelectionSerial;
      var request = api('/api/themes').then(function (d) {
        if (serial !== themeRefreshSerial || selectionSerial !== themeSelectionSerial || themeApplyInFlight || themeQueuedThemeId) return;
        var rawCurrent = normalizeThemeChoice(d && d.current);
        // 独立应用已删除跟随系统 旧配置或系统配色按独立页面当前解析出的深浅色显示选中态
        if (WDD_STANDALONE) {
          var standaloneDark = !!(document && document.documentElement && document.documentElement.getAttribute('data-theme') === 'dark');
          if (rawCurrent === 'system') rawCurrent = standaloneDark ? 'dark' : 'default';
          else if (/^([a-z0-9-]+)-system$/.test(rawCurrent || '')) rawCurrent = rawCurrent.replace(/-system$/, standaloneDark ? '-dark' : '-light');
        }
        var current = ALLOWED_THEMES.indexOf(rawCurrent) >= 0 ? rawCurrent : 'default';
        if (themePendingThemeId) {
          if (d && normalizeThemeChoice(d.current) === themePendingThemeId && themeApplyWasApplied(d, d.current)) {
            markThemeApplied(themePendingThemeId, false);
          } else {
            syncThemeSelection(themePendingThemeId);
            themeSavedThemeId = d && normalizeThemeChoice(d.current) === themePendingThemeId ? themePendingThemeId : themeSavedThemeId;
            setThemeStatus('saved', themePendingThemeId);
            scheduleThemeRetry(themeRetryDelay);
          }
          return;
        }
        syncThemeSelection(current);
        themeSavedThemeId = current;
        if (d && d.applied === true) {
          var appliedId = current;
          if (!WDD_STANDALONE && typeof d.appliedThemeId === 'string') {
            var rawApplied = normalizeThemeChoice(d.appliedThemeId);
            if (rawApplied === current) appliedId = current;
            else if (/^([a-z0-9-]+)-system$/.test(current) && rawApplied.indexOf(current.slice(0, -7) + '-') === 0) appliedId = current;
            else if (ALLOWED_THEMES.indexOf(rawApplied) >= 0) appliedId = rawApplied;
          }
          themeAppliedThemeId = appliedId;
          setThemeStatus('applied', appliedId);
        } else if (d && (d.state === 'saved' || d.applied === false)) {
          if (d.retryable !== false && (d.state === 'saved' || isRecoverableThemeError({ message: d.reason }))) {
            persistPendingTheme(current);
            themeDesiredThemeId = current;
            setThemeStatus('saved', current);
            scheduleThemeRetry(themeRetryDelay);
          } else {
            setThemeStatus('saved-error', current);
          }
        } else {
          // /api/themes 只返回 current；无 pending 时它已经是当前生效主题。
          themeAppliedThemeId = current;
          setThemeStatus('applied', current);
        }
      }).catch(function () {}).finally(function () {
        if (themeLoadInFlight === request) themeLoadInFlight = null;
      });
      themeLoadInFlight = request;
      return request;
    }
    function refreshThemeStatus() {
      return loadThemes();
    }
    function selectTheme(id) {
      id = normalizeThemeChoice(id);
      if (!WDD_STANDALONE && !sessState.themeTakeover) return;
      if (ALLOWED_THEMES.indexOf(id) < 0) return;
      themeSelectionSerial++;
      themeRetryDelay = THEME_RETRY_BASE_MS;
      themeDesiredThemeId = id;
      if (themeApplyInFlight && themeApplyInFlight.id !== id) themeQueuedThemeId = id;
      else themeQueuedThemeId = null;
      persistPendingTheme(id);
      syncThemeSelection(id);
      setThemeStatus('applying', id);
      drainThemeApplies();
    }
    // 上排深浅模式：保留已选配色，组合成新的主题 id 后交给 selectTheme 统一应用。
    function selectThemeMode(mode) {
      if (mode === 'default') mode = 'light';
      if (mode !== 'light' && mode !== 'dark' && mode !== 'system' && mode !== 'nebula') return;
      selectTheme(composeThemeId(mode, themeParts(currentThemeId).style));
    }
    // 下排配色方案：经典回到浅色/深色默认配色，六套配色沿用上排当前模式。
    function selectThemeStyle(style) {
      if (THEME_PALETTE_IDS.indexOf(style) < 0) return;
      var parts = themeParts(currentThemeId);
      var mode = parts.mode;
      if (mode === 'nebula') mode = currentAppearanceDark() ? 'dark' : 'light';
      selectTheme(composeThemeId(mode, style));
    }
    function applyTheme(id) {
      return api('/api/theme-apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: id }),
      });
    }
    // 壁纸控件仅在毛玻璃下显示；保留默认主题下上传壁纸的兼容目标。
    function themeSelectValue() {
      return currentThemeId !== 'default' && currentThemeId !== 'dark' && currentThemeId !== 'system' ? currentThemeId : 'nebula';
    }
    // 页面主题由 daemon 在早期注入/加载时恢复；不要延迟 POST 旧主题，
    // 否则旧页面的异步请求可能覆盖用户刚选择的主题。
    // CodeDaddy 的主题由官方 agents.settings 持久化，不再重放旧 daemon 待应用项。
    themePendingThemeId = readPendingThemeId();
    themePendingPersisted = !!themePendingThemeId;
    if (themePendingThemeId) {
      syncThemeSelection(themePendingThemeId);
      setThemeStatus('saved', themePendingThemeId);
      scheduleThemeRetry(THEME_RETRY_BASE_MS);
    }
    function onThemeLifecycleRefresh() { refreshThemeStatus(); }
    listen(window, 'focus', onThemeLifecycleRefresh);
    listen(window, 'pageshow', onThemeLifecycleRefresh);
    listen(window, 'online', onThemeLifecycleRefresh);
    listen(document, 'visibilitychange', onThemeLifecycleRefresh);
    listen(window, 'workdaddy:theme-status', onThemeLifecycleRefresh);
    listen(window, 'workdaddy:cdp-status', onThemeLifecycleRefresh);
    registerDisposer(function () {
      if (themeRetryTimer) { clearTimeout(themeRetryTimer); themeRetryTimer = null; }
      if (themeSyncTimer) { clearInterval(themeSyncTimer); themeSyncTimer = null; }
    });
    // __wbsThemeStateBlockEnd

