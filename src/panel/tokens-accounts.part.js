    // 与 daemon 的 tokenRefreshAdvanceMs 同源。进入续期窗口属于自动续期的正常阶段，
    // 只做中性提示；不足 24 小时、已过期或续期失败才标红。
    function tokenAdvanceDays(value) {
      var days = Number(value);
      return days === 3 || days === 7 || days === 14 ? days : 7;
    }

    function tokenTimeMs(value) {
      var n = Number(value);
      if (!isFinite(n) || n <= 0) return 0;
      return n < 1e11 ? n * 1000 : n;
    }

    function tokenRefreshFailed(account) {
      var attempt = account && account.tokenRefreshAttempt;
      if (!attempt || attempt.ok !== false) return false;
      var at = tokenTimeMs(attempt.at);
      if (!at) return false;
      // 失败之后若已有更晚的成功换发（lastRefreshTime 更新），不再显示失败。
      return at >= tokenTimeMs(account.lastRefreshTime);
    }

    function tokenRefreshedToday(account, now) {
      var last = tokenTimeMs(account && account.lastRefreshTime);
      return last > 0 && now - last < 24 * 3600 * 1000;
    }

    function tokenState(expiresAt, account, advanceDays) {
      var days = tokenAdvanceDays(advanceDays);
      var rejected = !!(account && account.authRejected === true);
      if (isIdentityExpired(account) && expiresAt) {
        return { level: 'expired', warn: true, expired: true, label: '已过期 ' + fmtDateTime(expiresAt), tag: '' };
      }
      if (!expiresAt) return { level: 'unknown', warn: false, label: '-', tag: '' };
      var expiresMs = Number(expiresAt);
      if (!isFinite(expiresMs)) expiresMs = Date.parse(String(expiresAt));
      if (!isFinite(expiresMs)) return { level: 'unknown', warn: false, label: '-', tag: '' };
      var now = Date.now();
      var diff = expiresMs - now;
      if (diff <= 0) return { level: 'expired', warn: true, expired: true, label: '已过期 ' + fmtDateTime(expiresMs), tag: '' };
      if (diff < 24 * 3600 * 1000) return { level: 'urgent', warn: true, renewing: true, label: '即将过期 ' + fmtDateTime(expiresMs), tag: '' };
      if (diff >= days * 24 * 3600 * 1000) return { level: 'ok', warn: false, label: fmtDate(expiresMs), tag: '' };
      // 已进入续期窗口：自动续期会按设置提前换发，不再按固定 7 天阈值标红。
      if (rejected) return { level: 'renewing', warn: false, renewing: true, label: fmtDateTime(expiresMs), tag: '' };
      if (tokenRefreshFailed(account)) return { level: 'failed', warn: true, renewing: true, label: fmtDateTime(expiresMs), tag: '续期失败' };
      if (tokenRefreshedToday(account, now)) return { level: 'renewing', warn: false, renewing: true, label: fmtDateTime(expiresMs), tag: '已续期' };
      return { level: 'renewing', warn: false, renewing: true, label: fmtDateTime(expiresMs), tag: '待续期' };
    }

    // 有效期悬浮详情：提前续期天数、当前续期状态与上次检查结果。
    function tokenDetailHtml(account) {
      if (!account) return '';
      var days = tokenAdvanceDays(state.tokenRefreshAdvanceDays);
      var ts = tokenState(account.tokenExpiresAt, account, days);
      var rejected = account.authRejected === true;
      var attempt = account.tokenRefreshAttempt || null;
      var attemptAt = tokenTimeMs(attempt && attempt.at);
      var attemptOk = !!(attempt && attempt.ok === true && attemptAt);
      var attemptFailed = !!(attempt && attempt.ok === false && attemptAt);
      var expiryText = account.tokenExpiresAt ? fmtDateTime(account.tokenExpiresAt) : '未知';
      var statusText;
      if (rejected) statusText = '凭据已失效 需重新登录';
      else if (ts.expired) statusText = '凭据已过期 请在当前设备重新登录';
      else if (ts.level === 'unknown') statusText = '有效期未知';
      else if (ts.level === 'urgent') statusText = '距离到期不足 1 天 打开面板时自动检查';
      else if (ts.level === 'failed') statusText = '上次续期失败 将自动重试';
      else if (ts.tag === '已续期') statusText = '今日已续期 明天再次检查';
      else if (ts.level === 'renewing') statusText = '已进入续期窗口 打开面板时自动检查';
      else statusText = '尚未到续期时间';
      var lastText;
      if (rejected) {
        var rejectedAt = tokenTimeMs(account.authRejectedAt);
        lastText = rejectedAt ? fmtDateTime(rejectedAt) + ' 凭据已失效' : '凭据已失效';
      } else if (attemptFailed) lastText = fmtDateTime(attemptAt) + ' 续期失败';
      else if (attemptOk) lastText = fmtDateTime(attemptAt) + ' 续期成功';
      else lastText = '尚未检查';
      // 异常状态标红、已续期/续期成功标绿，其余保持中性，便于扫一眼分辨续期进度。
      var statusTone = '';
      if (rejected || ts.expired || ts.level === 'failed' || ts.level === 'urgent') statusTone = ' is-warn';
      else if (ts.tag === '已续期') statusTone = ' is-ok';
      var lastTone = rejected || attemptFailed ? ' is-warn' : (attemptOk ? ' is-ok' : '');
      return '<div class="wbs-token-tip">' +
        '<div class="wbs-daily-popover-head"><strong>自动续期</strong><span>到期前 ' + days + ' 天续期</span></div>' +
        '<div class="wbs-token-tip-rows">' +
        '<div class="wbs-token-tip-row"><span>有效期至</span><b>' + esc(expiryText) + '</b></div>' +
        '<div class="wbs-token-tip-row' + statusTone + '"><span>续期状态</span><b>' + esc(statusText) + '</b></div>' +
        '<div class="wbs-token-tip-row' + lastTone + '"><span>上次检查</span><b>' + esc(lastText) + '</b></div>' +
        '</div></div>';
    }

    // 账号被服务端吊销 / 同链被其它产品持有时的明确原因：不能只反复显示笼统的「登录身份过期」。
    // 服务端吊销最常见的原因是另一台设备共用同一份导出备份触发同链并发检测，文案直接给出
    // 这种可能和下一步（各设备分别官方登录），而不是只让用户重复登录猜原因。
    function accountRevokedDetail(a) {
      if (!a || a.authRejected !== true) return '';
      if (a.authRejectedReason === 'foreign-chain') return '同一登录态已在其它产品使用 请在本产品重新登录该账号';
      if (a.authRejectedReason === 'seamless-unbound') return '旧版无感登录签发的凭据缺少设备绑定 已失效 请重新登录该账号';
      return '刷新凭据已被服务端吊销 可能另一台设备正在使用同一份导出备份 请在各设备分别官方登录 当前设备需要重新登录该账号';
    }

    // 账号健康徽标只保留四种状态：健康 / 积分不足 / 模型限流 / 身份过期。
    // 只有身份过期（含认证备份无效）使用红色 bad，其余风险统一为黄色 warn。
    function accountHealth(a) {
      // 凭据只是本地解不开（加密信封 + 取钥失败）时宿主仍可能在线，文案不能说成过期。
      if (a && a.authValid === false && a.credentialVerified === false && a.tokenUsable === false) {
        return { level: 'bad', label: '凭据不可读', detail: '需要重新登录' };
      }
      // 服务端明确拒绝（吊销/foreign-chain）：直接给出原因，而不是笼统的「身份过期」。
      if (a && a.authRejected === true) {
        return {
          level: 'bad',
          label: a.authRejectedReason === 'foreign-chain' ? '需重新登录' : '凭据已吊销',
          detail: accountRevokedDetail(a),
        };
      }
      if (a && (a.authValid === false || isIdentityExpired(a) || a.creditExpired)) {
        return { level: 'bad', label: '身份过期', detail: '需要重新登录' };
      }
      var rateLimits = a && Array.isArray(a.modelRateLimits) ? a.modelRateLimits.filter(function (record) {
        return record && record.modelId;
      }) : [];
      var reasons = [];
      // 积分缓存过期（creditsStale）时余额不是当前事实，不能再据此宣称「积分不足」，
      // 否则一次失败的积分刷新就会把账号误标成黄色。
      var creditLow = !!(a && typeof a.credits === 'number' && isFinite(a.credits) && !a.creditUnlimited && a.creditsStale !== true && a.credits < 100);
      if (creditLow) reasons.push('积分不足 剩余 ' + a.credits + ' 低于 100');
      if (rateLimits.length) {
        var lines = rateLimits.map(function (record) {
          var name = String(record.modelName || record.modelId || '未知模型');
          var reset = record.resetAt ? Number(record.resetAt) : 0;
          var hasReset = !!reset && isFinite(reset);
          var when = hasReset
            ? modelLimitResetLabel(record, false) + fmtDateTimeSeconds(reset) + ' ' + fmtCreditExpiry(reset) + ''
            : modelLimitResetLabel(record, true);
          return name + ' ' + modelLimitKind(record) + ' ' + when;
        });
        reasons.push('模型限流 ' + lines.length + '\n' + lines.join('\n'));
      }
      if (!reasons.length) return { level: 'good', label: '健康', detail: '账号状态正常' };
      return {
        level: 'warn',
        label: creditLow ? '积分不足' : '模型限流',
        detail: reasons.join('\n'),
      };
    }

    function healthBadgeHtml(a) {
      var health = accountHealth(a);
      var title = ' title="' + escAttr('账号健康 ' + health.detail) + '"';
      // 模型限流可直接悬浮/点击查看模型名、限制类型和重置时间列表，
      // 复用已有的模型限制弹层，不再只显示“N 个模型受限”。
      if (health.label === '模型限流') {
        // 用自定义弹层展示模型名/结束时间列表，避免与原生 title 悬浮提示重复。
        return '<span class="wbs-health-badge wbs-health-' + health.level + ' wbs-health-model-limit"' +
          ' data-uid="' + escAttr(a && a.uid || '') + '" role="button" tabindex="0"' +
          ' aria-haspopup="dialog" aria-controls="wbs-status-popover" aria-expanded="false"' +
          ' aria-label="' + escAttr('账号健康 ' + health.detail) + '">' + esc(health.label) + '</span>';
      }
      return '<span class="wbs-health-badge wbs-health-' + health.level + '"' + title + '>' + esc(health.label) + '</span>';
    }
    // 积分刷新、限流记录变化可能走增量更新路径，不重建整张卡片；这里同步替换徽标，
    // 避免积分已经低于 100 或限流解除后，健康状态仍停留在上一次渲染。
    function updateHealthBadgeForCard(card, account) {
      if (!card || !account) return;
      var group = card.querySelector('.wbs-name-group');
      if (!group) return;
      var existing = group.querySelector('.wbs-health-badge');
      var html = healthBadgeHtml(account);
      if (existing) existing.outerHTML = html;
      else group.insertAdjacentHTML('beforeend', html);
    }

    function render(data) {
      var previous = state.accounts;
      state.accountRendered = true;
      var currentChanged = previous.length > 0 && (state.current && state.current.uid) !== (data.current && data.current.uid);
      state.sharedPoolEnabled = !!data.sharedPoolEnabled;
      state.tokenRefreshAdvanceDays = tokenAdvanceDays(data.tokenRefresh && data.tokenRefresh.advanceDays);
      state.current = data.current;
      state.accounts = mergeAccountSnapshot(previous, data.accounts || []);
      // 页面重载后还没有积分缓存，或刚切换账号：等本轮积分齐备后校正一次顺序。
      if (currentChanged || (!previous.length && state.accounts.some(function (account) { return !Array.isArray(account.creditSegments); }))) {
        state.accountSortPending = true;
      }
      if (!previous.length || !state.open || currentChanged) sortAccountsByCreditExpiry();
      else sortAccountsByCreditExpiry(true);
      state.creditRemaining = state.accounts.length;
      updateAccountSummary();
      var list = accountsPane.querySelector('.wbs-acct-list');
      var layoutKey = accountCardLayoutKey();
      if (list && state.accountLayoutKey === layoutKey) {
        if (!state.open) reorderAccountCards();
        updateCheckinCells(state.accounts);
        updateDailyProgressCells();
        state.accounts.forEach(function (account) { updateCreditCell(account.uid, account.credits, account.creditSegments); });
        return;
      }
      state.accountLayoutKey = layoutKey;
      if (!list) { list = el('div', 'wbs-acct-list'); accountsPane.insertBefore(list, accountsPane.firstChild); }
      if (typeof closeAccountNotePopover === 'function') closeAccountNotePopover();
      if (typeof hideTokenTooltipWithin === 'function') hideTokenTooltipWithin(list);
      list.innerHTML = '';
      if (!state.accounts.length) {
        // 宿主名不能写死：CodeDaddy 的宿主是 CodeBuddy，文案里出现 WorkBuddy 会让
        // 刚安装的用户以为账号页坏了。
        list.appendChild(el('div', 'wbs-empty', '还没有备份账号 打开或登录一次 ' + (CAPS.clientName || 'WorkBuddy') +
          ' 后会自动备份'));
        return;
      }
      state.accounts.forEach(function (a) {
        var isCur = state.current && a.uid === state.current.uid;
        var credits = a.credits;
        var card = el('div', 'wbs-card' + (isCur ? ' cur' : ''));
        card.setAttribute('data-uid', a.uid);
        // 版本标签：个人账号不显示徽标；企业账号显示企业名称（enterpriseName），缺省回退「企业」。
        var editionBadge = a.type === 'personal' ? '' : (a.enterpriseName ? a.enterpriseName : (a.type ? '企业' : ''));
        var badge = editionBadge ? '<span class="wbs-badge">' + esc(editionBadge) + '</span>' : '';
        var checkinBadge = checkinBadgeHtml(a);
        // 认证无效/模型限流统一由健康徽标展示，避免同一状态出现多个重复标签。
        // 身份失效的账号切不过去：死凭据写进宿主会被立刻清空，还会顶掉当前正在用的账号。
        // 这里改成复制按钮，复制账号后用「登录新账号」重新授权，登录才会新建一条链。
        var expired = isIdentityExpired(a) || a.creditExpired;
        var needsRelogin = a.authValid === false || a.authRejected === true;
        var deadAccount = needsRelogin || expired;
        var switchLabel = deadAccount
          ? '身份已失效 复制账号后用 登录新账号 重新授权'
          : '切换';
        var copyValue = String(a.phone || a.uin || a.nickname || a.uid || '');
        var switchButton = deadAccount
          ? '<button class="wbs-icon-btn wbs-acc-copy" type="button" title="复制账号" data-copy="' + escAttr(copyValue) + '">' + MODEL_COPY_SVG + '</button>'
          : '<button class="wbs-icon-btn wbs-acc-switch" type="button" title="' + switchLabel + '" data-uid="' + escAttr(a.uid) + '" data-name="' + escAttr(accountDisplayName(a, state.mask)) + '" data-relogin="' + (needsRelogin ? '1' : '0') + '">' + SWITCH_SVG + '</button>';
        var ops = (isCur
          ? ''
          : switchButton +
            '<button class="wbs-icon-btn wbs-del" type="button" title="删除" data-uid="' + escAttr(a.uid) + '" data-name="' + escAttr(accountDisplayName(a, state.mask)) + '">' + TRASH_SVG + '</button>');
        ops = '<div class="wbs-ops"' + (isCur ? ' hidden' : '') + '>' + ops + '</div>';
        // 国际版没有手机号：用 UIN（账号唯一数字标识）替代展示；国内版仍显示手机。
        // 两种标签都放在摘要行的同一位置，靠 accountMetaCellsHtml 统一生成。
        var rawName = a.nickname || '(未命名)';
        var rawId = a.phone ? a.phone : (a.uin ? a.uin : '-');
        var nameVal = accountDisplayName(a, state.mask);
        var metaCells = accountMetaCellsHtml(a);
        card.innerHTML =
          '<div class="wbs-info">' +
          '<div class="wbs-row1"><div class="wbs-name-group"><button type="button" class="wbs-account-name" data-uid="' + escAttr(a.uid) + '" aria-label="查看或编辑账号备注" aria-haspopup="dialog" aria-controls="wbs-account-note-popover" aria-expanded="false"><span class="wbs-name">' + esc(nameVal) + '</span><span class="wbs-account-name-edit" aria-hidden="true">' + MODEL_EDIT_SVG + '</span></button>' + badge + dailyRingsHtml(a) + checkinBadge + healthBadgeHtml(a) + '</div>' + ops + '</div>' +
          '<div class="wbs-credit-cell">' + creditBlockHtml(credits, a.creditSegments, a, metaCells) + '</div>' +
          '</div>';
        list.appendChild(card);
      });
      applyAccountMask();
      // 身份失效的账号只给复制入口：把账号复制出来，再用「登录新账号」重新授权。
      list.querySelectorAll('.wbs-acc-copy').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var text = btn.getAttribute('data-copy') || '';
          if (!text) return;
          copyPlainText(text).then(function () {
            toast('已复制账号 请点 登录新账号 用该账号重新授权', false, root);
          }).catch(function () {
            toast('复制失败 请手动记下账号', true, root);
          });
        });
      });
      // 切换按钮：两击确认（第一次点击进入确认态，3s 内再点才真正切换，防止误触）
      list.querySelectorAll('.wbs-acc-switch').forEach(function (btn) {
        var armed = false;
        var armedTimer = null;
        var switchTitle = btn.getAttribute('title');
        btn.addEventListener('click', function () {
          if (btn.disabled) return;
          if (!armed) {
            armed = true;
            btn.classList.add('armed');
            btn.setAttribute('title', '再次点击确认切换');
            var targetAccount = null;
            for (var ai = 0; ai < state.accounts.length; ai++) {
              if (state.accounts[ai].uid === btn.dataset.uid) { targetAccount = state.accounts[ai]; break; }
            }
            var relogin = !!(targetAccount && targetAccount.authValid === false);
            var needsLogin = relogin || !!(targetAccount && (isIdentityExpired(targetAccount) || targetAccount.creditExpired));
            toast('再次点击确认切换为 ' + btn.dataset.name + '' +
              (relogin ? ' 该账号认证备份无效 将打开登录页重新登录' : needsLogin ? ' 可能需要重新登录' : ''), false, root);
            clearTimeout(armedTimer);
            armedTimer = setBuildTimeout(function () {
              armed = false;
              btn.classList.remove('armed');
              btn.setAttribute('title', switchTitle);
            }, 3000);
            return;
          }
          clearTimeout(armedTimer);
          armed = false;
          btn.classList.remove('armed');
          btn.disabled = true;
          var prevTitle = switchTitle;
          var wantsRelogin = btn.getAttribute('data-relogin') === '1';
          btn.setAttribute('title', '切换中');
          // 共享池开启时，切换账号后会话物理 id 不变、只转移归属。先把当前
          // 会话记到 sessionStorage，页面刷新后由注入脚本自动重新打开。
          if (isSharedPoolEnabledUI() || state.sharedPoolEnabled) {
            var pendingPoolSession = acSwitchConversationId();
            if (pendingPoolSession) {
              try { sessionStorage.setItem(SEARCH_OPEN_KEY, JSON.stringify({ id: pendingPoolSession, at: Date.now() })); } catch (_) {}
            }
          }
          api('/api/switch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              uid: btn.dataset.uid,
              reload: true,
              currentConversationId: acSwitchConversationId(),
            }),
          })
            .then(function (r) {
              var autoCopy = r && r.autoCopy;
              var automationSync = r && r.automationSync;
              var officialAutomationSync = r && r.officialAutomationSync;
              var automationCopied = (automationSync && automationSync.copied || 0) + (officialAutomationSync && officialAutomationSync.copied || 0);
              var automationChanged = automationCopied + (officialAutomationSync && officialAutomationSync.updated || 0) + (officialAutomationSync && officialAutomationSync.removed || 0);
              var automationError = (automationSync && automationSync.error) || (officialAutomationSync && officialAutomationSync.error);
              var sharedPoolResult = r && r.sharedPool;
              var sharedPoolError = sharedPoolResult && sharedPoolResult.enabled && sharedPoolResult.error;
              var switchError = automationError || sharedPoolError;
              var switchedLabel = resolveAccountLabel(
                { uid: (r && r.uid) || btn.dataset.uid, nickname: r && r.nickname },
                (r && (r.nickname || r.uid)) || btn.dataset.uid
              );
              var successText = sharedPoolResult && sharedPoolResult.enabled
                ? '已切换为 ' + switchedLabel + ' 会话已随账号转移'
                : automationChanged ? '已切换为 ' + switchedLabel + ' 已同步定时任务'
                  : autoCopy && autoCopy.jobId ? '已切换为 ' + switchedLabel + ' 正在同步已标记会话'
                    : '已切换为 ' + switchedLabel + ' 开始领取积分';
              // 兜底文案优先用 daemon 返回的 hint：codebuddy 走原生会话替换，切换即时生效
              // （无需重启/刷新），"重启后生效"只适用于 WorkBuddy 文件替换且 CDP 刷新失败的场景。
              toast(
                switchError ? '已切换为 ' + switchedLabel + ' ' + switchError
                  : r.reloaded ? successText : (r.hint || '已切换为 ' + switchedLabel + ' 重启后生效'),
                !!switchError,
                root
              );
              if (autoCopy && autoCopy.jobId) pollAutoCopyJob(autoCopy.jobId, switchedLabel);
              setBuildTimeout(refresh, 1500);
            })
            .catch(function (e) {
              try { sessionStorage.removeItem(SEARCH_OPEN_KEY); } catch (_) {}
              if (!wantsRelogin) {
                toast('切换失败: ' + e.message, true, root);
                return null;
              }
              // 认证备份无效时切换必然失败：改用假退出打开登录页，让用户重新登录修复备份。
              return api('/api/logout', { method: 'POST' }).then(function () {
                toast('认证备份无效 已退出当前账号并打开登录页 请重新登录 ' + btn.dataset.name + '', false, root);
              }).catch(function (logoutError) {
                toast('重新登录失败: ' + (logoutError.message || logoutError), true, root);
              });
            })
            .finally(function () { btn.disabled = false; btn.setAttribute('title', prevTitle || '切换'); });
        });
      });
      // 删除按钮：二次确认（永久删除本地备份）
      list.querySelectorAll('.wbs-del').forEach(function (btn) {
        var armed = false;
        btn.addEventListener('click', function () {
          if (btn.disabled) return;
          if (!armed) {
            armed = true;
            btn.classList.add('armed');
            btn.setAttribute('title', '确认永久删除');
            toast('将永久删除 ' + btn.dataset.name + '的本地备份 不可恢复', true, root);
            setBuildTimeout(function () {
              armed = false;
              btn.classList.remove('armed');
              btn.setAttribute('title', '删除');
            }, 3000);
            return;
          }
          btn.disabled = true;
          api('/api/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uid: btn.dataset.uid }),
          })
            .then(function () {
              toast('已永久删除 ' + btn.dataset.name + '的备份', false, root);
              refresh();
            })
            .catch(function (e) { toast('删除失败: ' + e.message, true, root); })
            .finally(function () {
              btn.disabled = false;
              btn.classList.remove('armed');
              btn.setAttribute('title', '删除');
              armed = false;
            });
        });
      });
    }

    function looksOfficiallyMasked(value) {
      return /\d{2,4}\*{2,}\d{2,4}/.test(String(value == null ? '' : value).trim());
    }

    // 卡片标题就是「账号备注」：备注优先，没有备注时显示手机号。
    // 昵称是 WorkBuddy 自带的展示名，可能为空、被官方脱敏，或者几个账号同名，
    // 只作为没有手机号（国际版）时的兜底，避免标题变成一串看不出是谁的 uid。
    function accountDisplayName(account, masked) {
      account = account || {};
      var note = String(account.note || '').trim();
      var nickname = String(account.nickname || '').trim();
      var phone = String(account.phone || '').trim();
      var label = note || phone || (looksOfficiallyMasked(nickname) ? '' : nickname) ||
        String(account.uin || '').trim() || String(account.uid || '').trim() || '(未命名)';
      if (!masked) return label;
      // 手机号按账号规则脱敏（155****3520）；备注/昵称仍按姓名规则脱敏。
      return maskAccountLabel(label);
    }

    // 账号设置弹窗里的账号标识。接口 /api/persona/settings 只回传 uid 与 nickname，
    // 而 nickname 往往是官方脱敏串（178****2089），accountDisplayName 会主动丢弃它
    // 并回落到 uid——用户就会在这里看到一串 UUID。先用本地账号补全手机号与备注，
    // 仍然取不到名字时退回官方脱敏昵称，总之不显示 UUID。
    function personaSourceLabel(source) {
      source = source || {};
      var local = null;
      for (var i = 0; i < state.accounts.length; i++) {
        if (String(state.accounts[i].uid) === String(source.uid)) { local = state.accounts[i]; break; }
      }
      var merged = local ? Object.assign({}, source, local) : source;
      var label = accountDisplayName(merged, state.mask);
      if (local) return label;
      var nickname = String(source.nickname || '').trim();
      if (String(label) === String(source.uid || '') && nickname) return state.mask ? maskAccountName(nickname) : nickname;
      return label;
    }

    function accountDisplayId(account, masked) {
      account = account || {};
      var value = String(account.phone || account.uin || '-').trim();
      return masked ? maskAccountId(value) : value;
    }

    function maskAccountName(name) {
      var s = String(name == null ? '' : name);
      if (!s.length) return s;
      if (s.length === 1) return '**';
      if (s.length === 2) return '**';
      return s.charAt(0) + new Array(s.length - 1).join('*') + s.charAt(s.length - 1);
    }

    function maskAccountId(v) {
      var s = String(v == null ? '' : v).trim();
      if (!s || s === '-') return s;
      if (/^\d+$/.test(s)) {
        if (s.length >= 7) return s.slice(0, 3) + '****' + s.slice(s.length - 4);
        return s.replace(/\d/g, '*');
      }
      return maskAccountName(s);
    }

    // 脱敏开关是账号页那一个（同 profile 存在 localStorage），其它页面只读它：
    // 账号页点了眼睛这里跟着脱敏，没点就不脱敏，不另存第二份状态。
    function accountMaskOn() {
      try { return localStorage.getItem(WBS_ACCOUNT_MASK_KEY) === '1'; } catch (_) { return false; }
    }

    // 手机号走账号规则（155****3520），备注与昵称走姓名规则；官方已经脱敏过的
    // 串保持原样，再脱一层只会丢信息。
    function maskAccountLabel(label) {
      var s = String(label == null ? '' : label).trim();
      if (!s) return s;
      if (looksOfficiallyMasked(s)) return s;
      return /^\d{6,}$/.test(s) ? maskAccountId(s) : maskAccountName(s);
    }

    // 眼睛按钮 + 卡片文本联动：恢复上次选择，点击切换脱敏/明文
    function applyAccountMask() {
      var eyeBtn = accountsPane.querySelector('.wbs-acct-eye');
      if (eyeBtn) {
        eyeBtn.innerHTML = state.mask ? EYE_OFF_SVG : EYE_SVG;
        var tip = state.mask ? '显示明文' : '隐藏敏感信息';
        eyeBtn.title = tip;
        eyeBtn.setAttribute('aria-label', tip);
      }
      var cards = accountsPane.querySelectorAll('.wbs-card');
      for (var c = 0; c < cards.length; c++) {
        var uid = cards[c].getAttribute('data-uid');
        var account = null;
        for (var i = 0; i < state.accounts.length; i++) {
          if (String(state.accounts[i].uid) === String(uid)) { account = state.accounts[i]; break; }
        }
        if (!account) continue;
        var nameEl = cards[c].querySelector('.wbs-name');
        if (nameEl) nameEl.textContent = accountDisplayName(account, state.mask);
        var valEl = cards[c].querySelector('.wbs-phone-cell .wbs-val');
        if (valEl) {
          valEl.textContent = accountDisplayId(account, state.mask);
        }
      }
    }

    function toggleAccountMask() {
      state.mask = !state.mask;
      try { localStorage.setItem(WBS_ACCOUNT_MASK_KEY, state.mask ? '1' : '0'); } catch (_) {}
      applyAccountMask();
      // 脱敏是全局开关：账号页点亮/熄灭后，其它已经画出来的界面立刻跟着变，
      // 不等下一次轮询，也不会出现「账号页脱敏了、会话页/连接图还是明文」。
      try {
        if (typeof sessionsState !== 'undefined' && sessionsState && typeof loadSessionAccounts === 'function') loadSessionAccounts();
        if (typeof sessionsState !== 'undefined' && sessionsState && sessionsState.list && sessionsState.list.length && typeof renderSessions === 'function') renderSessions();
        if (typeof connGraphOpen === 'function' && connGraphOpen() && typeof renderConnGraph === 'function') renderConnGraph();
      } catch (_) {}
    }

    // 本地账号资料查询：账号页与同步设置页各自读一份，按 uid 取任一可用的。
    function localAccountByUid(uid) {
      var key = String(uid || '');
      if (!key) return null;
      var lists = [];
      if (typeof state !== 'undefined' && state && Array.isArray(state.accounts)) lists.push(state.accounts);
      if (typeof sessionsState !== 'undefined' && sessionsState && Array.isArray(sessionsState.accounts)) lists.push(sessionsState.accounts);
      for (var li = 0; li < lists.length; li++) {
        for (var i = 0; i < lists[li].length; i++) {
          if (String((lists[li][i] && lists[li][i].uid) || '') === key) return lists[li][i];
        }
      }
      if (typeof state !== 'undefined' && state && state.current && String(state.current.uid || '') === key) return state.current;
      return null;
    }

    // 账号显示名与脱敏的唯一出口：账号页以外的页面、浮层、连接图、下拉、提示气泡都走它。
    // 有本地资料按账号卡片口径（备注 > 手机号 > 昵称，官方脱敏串不顶名），没有资料退回
    // 传入昵称；是否脱敏只认账号页那颗眼睛（accountMaskOn），别处不另存开关。
    // 官方脱敏串在未脱敏时也不该顶到名字上：有本地手机号就显示完整手机号。
    function resolveAccountLabel(account, fallbackName) {
      account = account || {};
      var uid = String(account.uid || '');
      var local = localAccountByUid(uid);
      if (local) {
        var plain = accountDisplayName(local, false);
        return accountMaskOn() ? maskAccountLabel(plain) : plain;
      }
      var masked = accountMaskOn();
      var fields = [account.note, account.phone, account.nickname, fallbackName];
      var label = '';
      for (var i = 0; i < fields.length; i++) {
        var value = String(fields[i] == null ? '' : fields[i]).trim();
        if (!value) continue;
        // 未脱敏时官方脱敏昵称（173****4325）不能当明文顶在名字上，退回下一个候选。
        if (!masked && looksOfficiallyMasked(value)) continue;
        label = value;
        break;
      }
      if (!label) label = String(account.uin || '').trim() || uid;
      return masked ? maskAccountLabel(label) : label;
    }

    var accountUpdateRevision = null;
    function refresh() {
      if (!CAPS.accounts) {
        // 无账号能力的客户端默认展示会话页；如果深链接已经切到其他 Tab，
        // 不要在 refresh 时把隐藏的 sessions 提前构建并启动轮询。
        var activeTab = root.querySelector('.wbs-tab.active');
        var activeName = activeTab ? activeTab.getAttribute('data-tab') : '';
        if ((!activeName || activeName === 'sessions') && sessionsPane && !sessionsPane.dataset.built) {
          buildSessionsPane();
        }
        return;
      }
      var forceDailyProgress = state.dailyProgressForceNext === true;
      state.dailyProgressForceNext = false;
      state.creditRunId++;
      state.activityRunId++;
      var requestId = state.accountRefreshId = (state.accountRefreshId || 0) + 1;
      return api('/api/accounts')
        .then(function (data) {
          if (!alive || requestId !== state.accountRefreshId) return;
          if (data && data.accountsRevision != null) {
            var accountsRevision = Number(data.accountsRevision);
            if (isFinite(accountsRevision)) accountUpdateRevision = accountsRevision;
          }
          render(data);
          refreshPersonaNotice();
          // WorkBuddy can complete today's check-in outside WorkDaddy. Ask the
          // idempotent official endpoint for the current account only, then
          // patch that card in place. An enabled check-in task owns the ordered
          // queue, but a newly logged-in account has no local record yet and
          // would otherwise stay on 「读取中」 until the next hourly run.
          var currentUid = String(data.current && data.current.uid || '').trim();
          var currentAccount = currentUid
            ? state.accounts.filter(function (account) { return String(account.uid) === currentUid; })[0]
            : null;
          var unknownCheckinAccounts = state.accounts.filter(function (account) {
            return account && account.checkin === undefined &&
              account.checkinUnavailable !== true &&
              account.authRejected !== true;
          });
          var currentCheckinUnknown = !!(currentAccount &&
            currentAccount.checkin === undefined &&
            currentAccount.checkinUnavailable !== true &&
            currentAccount.authRejected !== true);
          var syncCheckinUids = [];
          if (CAPS.checkin !== false) {
            if (data.checkinAutomationEnabled) {
              // 跨天后所有账号都还没有今日签到结论：批量同步，避免非当前账号一直停在「读取中」。
              syncCheckinUids = unknownCheckinAccounts.map(function (account) { return account.uid; });
            } else if (currentUid && currentCheckinUnknown) {
              syncCheckinUids = [currentUid];
            }
          }
          if (syncCheckinUids.length) {
            var batchCheckinSync = !!data.checkinAutomationEnabled;
            api('/api/accounts/checkin-sync', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: batchCheckinSync ? JSON.stringify({ uids: syncCheckinUids }) : '{}',
            }).then(function (sync) {
              if (!alive || requestId !== state.accountRefreshId || !sync) return;
              var results = Array.isArray(sync.results) ? sync.results : (sync.result ? [sync.result] : []);
              var patched = [];
              results.forEach(function (result) {
                if (!result) return;
                var resultUid = String(result.uid || data.current && data.current.uid || '').trim();
                if (!resultUid) return;
                var target = state.accounts.filter(function (account) { return String(account.uid) === resultUid; })[0];
                if (!target) return;
                target.checkin = { ok: !!result.ok, inactive: !!result.inactive, code: result.code, message: result.message };
                patched.push(target);
              });
              if (patched.length) updateCheckinCells(patched);
            }).catch(function () {});
          }
          fetchCreditsForAccounts();
          fetchActivityForAccounts();
          fetchDailyProgressForAccounts(forceDailyProgress);
          pollActiveSessionCopyNotice();
        })
        .catch(function (e) {
          if (!alive || requestId !== state.accountRefreshId) return;
          if (state.accounts.length) {
            toast('账号刷新失败 已保留上次结果', true, root);
            return;
          }
          var failure = apiFailureText(e);
          var msg = '<div class="wbs-empty">' + esc(failure.label) + ': ' + esc(e.message || e) + '<br>' + esc(failure.hint) + '</div>';
          var list = accountsPane.querySelector('.wbs-acct-list');
          if (!list) { list = el('div', 'wbs-acct-list'); accountsPane.insertBefore(list, accountsPane.firstChild); }
          list.innerHTML = msg;
          state.accountLayoutKey = null;
        });
    }

    function updateAccountSummary() {
      var count = accountsPane.querySelector('#wbs-acct-count');
      var total = accountsPane.querySelector('#wbs-acct-total');
      if (!count || !total) return;
      count.textContent = String(state.accounts.length);
      if (!state.accounts.length) {
        state.creditSummaryValue = 0;
        total.textContent = fmtCredits(0);
        return;
      }
      var hasExpiredAccount = false;
      // 初次打开时如果接口带有缓存积分，先把它作为已知值；后续刷新期间始终保留上一次完整结果。
      if (state.creditSummaryValue === null) {
        var cachedSum = 0;
        var cachedCount = 0;
        state.accounts.forEach(function (a) {
          if (isIdentityExpired(a) || a.creditExpired) { hasExpiredAccount = true; return; }
          if (typeof a.credits === 'number' && isFinite(a.credits)) {
            cachedSum += a.credits;
            cachedCount++;
          }
        });
        if (cachedCount) state.creditSummaryValue = cachedSum;
      } else {
        // 账号元数据刷新可能先标记身份过期，而积分批次尚未开始；立即移除
        // 该账号的旧缓存，避免总额在刷新窗口继续统计过期账号。
        var eligibleCachedSum = 0;
        state.accounts.forEach(function (a) {
          if (isIdentityExpired(a) || a.creditExpired) { hasExpiredAccount = true; return; }
          if (typeof a.credits === 'number' && isFinite(a.credits)) eligibleCachedSum += a.credits;
        });
        if (hasExpiredAccount) state.creditSummaryValue = eligibleCachedSum;
      }
      total.textContent = state.creditSummaryValue === null ? '查询中' : fmtCredits(state.creditSummaryValue);
    }

    function updateCheckinCells(accounts) {
      var cards = accountsPane.querySelectorAll('.wbs-card');
      var byUid = {};
      (accounts || []).forEach(function (a) {
        for (var j = 0; j < state.accounts.length; j++) {
          if (state.accounts[j].uid === a.uid) {
            state.accounts[j].checkin = a.checkin;
            if (Object.prototype.hasOwnProperty.call(a, 'activityStreak') &&
                (isKnownActivityStreak(a.activityStreak) || !isKnownActivityStreak(state.accounts[j].activityStreak))) {
              state.accounts[j].activityStreak = a.activityStreak;
            }
            if (Object.prototype.hasOwnProperty.call(a, 'todayUsage')) state.accounts[j].todayUsage = a.todayUsage;
            state.accounts[j].modelRateLimits = Array.isArray(a.modelRateLimits) ? a.modelRateLimits : [];
            byUid[a.uid] = state.accounts[j];
            break;
          }
        }
      });
      for (var i = 0; i < cards.length; i++) {
        var uid = cards[i].getAttribute('data-uid');
        var account = byUid[uid];
        if (!account) continue;
        var cell = cards[i].querySelector('.wbs-credit-cell');
        var status = cell && cell.querySelector('.wbs-account-tags');
        if (status) status.outerHTML = accountStatusTagsHtml(account);
        updateHealthBadgeForCard(cards[i], account);
        var nameGroup = cards[i].querySelector('.wbs-name-group');
        var checkinSlot = nameGroup && nameGroup.querySelector('.wbs-checkin-slot');
        var checkinBadge = checkinBadgeHtml(account);
        if (checkinSlot) {
          if (checkinBadge) checkinSlot.outerHTML = checkinBadge;
          else checkinSlot.remove();
        } else if (checkinBadge && nameGroup) {
          nameGroup.insertAdjacentHTML('beforeend', checkinBadge);
        }
        if (cell) {
          // 不再整格隐藏/清空：过期时由 creditBlockHtml 展示「登录身份过期」诊断文案
          cell.classList.remove('wbs-credit-hidden');
          if (typeof hideTokenTooltipWithin === 'function') hideTokenTooltipWithin(cell);
          cell.innerHTML = creditBlockHtml(account.credits, account.creditSegments, account, accountMetaCellsHtml(account));
          var switchBtn = cards[i].querySelector('.wbs-acc-switch');
          if (switchBtn) switchBtn.style.display = '';
        }
      }
      updateDailyProgressCells();
    }

    // Completion events update existing rows without replacing the account list or scroll position.
    var accountRefreshPending = false;
    var accountCreditRefreshPromise = null;
    var lastAccountCreditRefreshAt = 0;
    // 官方积分只在打开面板时查一次会长期停留在旧值；消息完成或限流记录变化后
    // 对当前账号补一次官方查询，限流徽标与积分卡片随即更新。
    function refreshCurrentAccountCredits() {
      if (!alive || !state.open || !state.current || !state.current.uid) return Promise.resolve();
      if (accountCreditRefreshPromise) return accountCreditRefreshPromise;
      var now = Date.now();
      if (now - lastAccountCreditRefreshAt < 5000) return Promise.resolve();
      lastAccountCreditRefreshAt = now;
      var uid = state.current.uid;
      accountCreditRefreshPromise = api('/api/credits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: uid })
      }).then(function (result) {
        if (!alive || !state.open) return;
        for (var i = 0; i < state.accounts.length; i++) {
          var account = state.accounts[i];
          if (account.uid !== uid) continue;
          if (typeof result.credits === 'number' && isFinite(result.credits)) account.credits = result.credits;
          account.creditUnlimited = !!result.unlimited;
          if (Array.isArray(result.segments)) account.creditSegments = result.segments;
          account.creditExpired = false;
          account.creditsStale = false;
          account.creditsFetchedAt = Date.now();
          if (state.current && String(state.current.uid) === String(uid)) {
            state.current.credits = account.credits;
            state.current.creditUnlimited = account.creditUnlimited;
            state.current.creditSegments = account.creditSegments;
          }
          updateCreditCell(uid, account.credits, account.creditSegments);
          updateCreditSummaryFromAccounts();
          break;
        }
      }).catch(function () {}).then(function () { accountCreditRefreshPromise = null; });
      return accountCreditRefreshPromise;
    }
    listen(window, 'workdaddy:accounts-updated', function () {
      if (!alive || !state.open || accountRefreshPending) return;
      accountRefreshPending = true;
      setBuildTimeout(function () {
        accountRefreshPending = false;
        if (!state.open) return;
        api('/api/accounts').then(function (data) {
          if (!alive || !state.open) return;
          // 状态变化（如另一产品重新登录后 authRejected 恢复）必须和布局键一起走 render：
          // 只调 updateCheckinCells 会把徽标刷新成「健康」，但卡片仍停在旧的复制按钮上。
          render(data);
          return refreshCurrentAccountCredits();
        }).catch(function () {});
      }, 150);
    });
    // 面板保持展开时从其它产品切回（例如在 WorkDaddy 重新登录后回到 CodeDaddy）：
    // 窗口重新获得焦点补一次快照，及时恢复身份状态与切换按钮，不必手动重新打开面板。
    var accountFocusRefreshAt = 0;
    listen(window, 'focus', function () {
      if (!alive || !state.open || !CAPS.accounts) return;
      var now = Date.now();
      if (now - accountFocusRefreshAt < 2000) return;
      accountFocusRefreshAt = now;
      refresh();
    });
    // 宿主自己换了账号（在客户端登录页登录 或直接在客户端里切号 或其它产品重新登录后回到这里）时
    // 面板收不到任何推送：轻量轮询当前账号 一旦变化立刻重拉账号列表与会话，
    // 卡片选中态和当前账号随之更新，不会停在旧账号或「没有选择账号」。
    // 同时捎带账号修订号：后台签到等操作完成后触发 accounts-updated 防抖刷新，
    // 复用这条已有的 2 秒轮询，不再额外新增检测请求，也不调用签到接口。
    var currentWatchBusy = false;
    setBuildInterval(function () {
      if (!alive || !state.open || !CAPS.accounts || !state.accountRendered) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (currentWatchBusy) return;
      currentWatchBusy = true;
      api('/api/current').then(function (current) {
        currentWatchBusy = false;
        if (!alive || !state.open) return;
        var uid = String((current && current.uid) || '');
        var known = state.current && state.current.uid ? String(state.current.uid) : '';
        if (uid !== known) {
          if (typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
          refresh();
          return;
        }
        var revision = current && current.accountsRevision != null ? Number(current.accountsRevision) : NaN;
        if (!isFinite(revision)) return;
        if (accountUpdateRevision === null) {
          accountUpdateRevision = revision;
          return;
        }
        if (revision === accountUpdateRevision) return;
        accountUpdateRevision = revision;
        try { window.dispatchEvent(new Event('workdaddy:accounts-updated')); } catch (_) {}
      }).catch(function () { currentWatchBusy = false; });
    }, 2000);

    var activityBatchPromise = null;
    var activityBatchPending = false;
    var activityRetryTimer = null;
    function fetchActivityForAccounts() {
      if (!alive || !state.open || !CAPS.accounts || !CAPS.growthDaily) return;
      clearTimeout(activityRetryTimer);
      var runId = ++state.activityRunId;
      // 快速重开时先让上一批在途请求结束，跨批次也最多两个并发。
      if (activityBatchPromise) { activityBatchPending = true; return; }
      var accounts = state.accounts.slice();
      var next = 0;
      var retryAt = 0;
      function worker() {
        if (!alive || !state.open || runId !== state.activityRunId || next >= accounts.length) return Promise.resolve();
        var account = accounts[next++];
        return api('/api/growth/streak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: account.uid }) })
          .then(function (result) { return result.activityStreak; })
          .catch(function () { return { days: null, status: 'unavailable' }; })
          .then(function (value) {
            if (!alive || !state.open || runId !== state.activityRunId) return;
            // Keep two workers, each with one request at a time. This endpoint
            // only reads the backend record; it never sends a prompt or checks in.
            return api('/api/growth/today-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: account.uid }) })
              .catch(function () { return null; })
              .then(function (today) { return { streak: value, today: today }; });
          })
          .then(function (result) {
            if (!alive || !state.open || runId !== state.activityRunId) return;
            var current = state.accounts.filter(function (a) { return a.uid === account.uid; })[0];
            if (!current) return;
            var value = result.streak;
            current.growthTodayActive = result.today;
            if (!result.today || result.today.ok !== true) retryAt = Math.max(retryAt, Date.now() + 30100);
            if (!isKnownActivityStreak(value)) {
              // daemon 对失败退避 30 秒：到期后再重试，避免重开面板时反复命中失败缓存。
              retryAt = Math.max(retryAt, (Number(value && value.fetchedAt) || Date.now()) + 30100);
            }
            if (isKnownActivityStreak(value) || !isKnownActivityStreak(current.activityStreak)) current.activityStreak = value;
            accountsPane.querySelectorAll('.wbs-card').forEach(function (card) {
              if (card.getAttribute('data-uid') !== current.uid) return;
              var slot = card.querySelector('.wbs-checkin-slot');
              if (slot) slot.outerHTML = checkinBadgeHtml(current);
              var growthControl = card.querySelector('.wbs-daily-rings');
              if (growthControl) {
                growthControl.classList.toggle('is-login-today', isGrowthActiveToday(current));
                growthControl.innerHTML = activityStreakHtml(current);
              }
            });
          }).then(worker);
      }
      activityBatchPromise = Promise.all([worker(), worker()]).finally(function () {
        activityBatchPromise = null;
        if (activityBatchPending) {
          activityBatchPending = false;
          fetchActivityForAccounts();
          return;
        }
        if (!alive || !state.open || runId !== state.activityRunId || !retryAt || state.activityRetryUsed) return;
        state.activityRetryUsed = true;
        activityRetryTimer = setBuildTimeout(function () {
          if (alive && state.open && runId === state.activityRunId) fetchActivityForAccounts();
        }, Math.max(0, retryAt - Date.now()));
      });
    }

    setBuildInterval(function () {
      if (!alive || !state.open || !CAPS.accounts || !CAPS.growthDaily) return;
      // Clear yesterday's fill even if the next backend request is still pending.
      updateDailyProgressCells();
      if (!activityBatchPromise) fetchActivityForAccounts();
    }, 60000);

    function requestCredit(uid) {
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          reject(new Error('积分查询超时'));
        }, 20000);
        api('/api/credits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: uid }),
        }).then(function (r) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(r);
        }).catch(function (e) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(e);
        });
      });
    }

    function updateCreditSummaryFromAccounts() {
      var sum = 0;
      state.accounts.forEach(function (account) {
        if (!isIdentityExpired(account) && !account.creditExpired && typeof account.credits === 'number' && isFinite(account.credits)) sum += account.credits;
      });
      state.creditSummaryValue = sum;
      updateAccountSummary();
    }

    function refreshCreditForAccount(uid) {
      uid = String(uid || '').trim();
      var account = state.accounts.find(function (item) { return item.uid === uid; });
      if (!uid || !alive || !account) return Promise.resolve();
      var generation = (state.creditRefreshGeneration[uid] || 0) + 1;
      state.creditRefreshGeneration[uid] = generation;
      if (isIdentityExpired(account) || account.creditExpired) {
        account.credits = null;
        account.creditSegments = [];
        account.creditUnlimited = false;
        account.creditExpired = true;
        updateCreditCell(uid, null, []);
        updateCreditSummaryFromAccounts();
        return Promise.resolve();
      }
      return requestCredit(uid).then(function (result) {
        if (!alive || generation !== state.creditRefreshGeneration[uid]) return;
        var account = state.accounts.find(function (item) { return item.uid === uid; });
        if (!account) return;
        state.creditRefreshGeneration[uid] = generation + 1;
        account.credits = typeof result.credits === 'number' && isFinite(result.credits) ? result.credits : null;
        account.creditSegments = Array.isArray(result.segments) ? result.segments : [];
        account.creditUnlimited = !!result.unlimited;
        account.creditExpired = false;
        account.creditsStale = false;
        account.creditsFetchedAt = Date.now();
        if (Object.prototype.hasOwnProperty.call(result, 'todayUsage')) account.todayUsage = result.todayUsage;
        updateCreditCell(uid, account.credits, account.creditSegments);
        updateCreditSummaryFromAccounts();
      }).catch(function (error) {
        if (!alive || generation !== state.creditRefreshGeneration[uid]) return;
        var account = state.accounts.find(function (item) { return item.uid === uid; });
        if (!account || !(error && error.payload && error.payload.expired)) return;
        state.creditRefreshGeneration[uid] = generation + 1;
        account.credits = null;
        account.creditSegments = [];
        account.creditUnlimited = false;
        account.creditExpired = true;
        updateCreditCell(uid, null, []);
        updateCreditSummaryFromAccounts();
      });
    }

    // 积分查询按 200ms 节奏发起，允许请求重叠，避免前一个账号的慢接口阻塞后续账号。
    function fetchCreditsForAccounts() {
      if (!state.open || !state.accounts || !state.accounts.length) return;
      var runId = ++state.creditRunId;
      var accounts = state.accounts.slice();
      state.creditRemaining = accounts.length;
      function settleBatch() {
        if (runId !== state.creditRunId || state.creditRemaining !== 0) return;
        if (state.accountSortPending) {
          state.accountSortPending = false;
          sortAccountsByCreditExpiry();
        } else {
          sortAccountsByCreditExpiry(true);
        }
        reorderAccountCards();
        // 后续后台批次仅将新过期账号移到末尾，积分到期顺序等下次打开时更新。
        updateCreditSummaryFromAccounts();
      }
      function queryAccount(a) {
        if (runId !== state.creditRunId || !state.open) return;
        var generation = state.creditRefreshGeneration[a.uid] || 0;
        if (isIdentityExpired(a) || a.creditExpired) {
          for (var i = 0; i < state.accounts.length; i++) {
            if (state.accounts[i].uid === a.uid) {
              state.accounts[i].credits = null;
              state.accounts[i].creditSegments = [];
              state.accounts[i].creditUnlimited = false;
              state.accounts[i].creditExpired = true;
              break;
            }
          }
          updateCreditCell(a.uid, null, []);
          state.creditRemaining = Math.max(0, state.creditRemaining - 1);
          settleBatch();
          return;
        }
        // 无论成功、HTTP 错误、身份过期还是超时，都必须进入 finally。
        Promise.resolve().then(function () { return requestCredit(a.uid); })
          .then(function (r) {
            if (runId !== state.creditRunId || generation !== (state.creditRefreshGeneration[a.uid] || 0)) return;
            var credits = r && typeof r.credits === 'number' && isFinite(r.credits) ? r.credits : null;
            var segments = r && Array.isArray(r.segments) ? r.segments : [];
            var unlimited = !!(r && r.unlimited);
            var hasTodayUsage = !!(r && Object.prototype.hasOwnProperty.call(r, 'todayUsage'));
            for (var i = 0; i < state.accounts.length; i++) {
              if (state.accounts[i].uid === a.uid) {
                state.accounts[i].credits = credits;
                state.accounts[i].creditSegments = segments;
                state.accounts[i].creditUnlimited = unlimited;
                state.accounts[i].creditExpired = false;
                state.accounts[i].creditsStale = false;
                state.accounts[i].creditsFetchedAt = Date.now();
                if (hasTodayUsage) state.accounts[i].todayUsage = r.todayUsage;
                break;
              }
            }
            updateCreditCell(a.uid, credits, segments);
          })
          .catch(function (e) {
            if (runId !== state.creditRunId || generation !== (state.creditRefreshGeneration[a.uid] || 0)) return;
            // daemon 对 token 失效返回结构化 401 {expired:true}：标记为登录身份过期，
            // 卡片上展示可诊断文案而不是空白或「-」（同样不弹 toast，避免面板抖动）。
            var accountExpired = !!(e && e.payload && e.payload.expired);
            for (var i = 0; i < state.accounts.length; i++) {
              if (state.accounts[i].uid === a.uid) {
                if (!accountExpired && state.accounts[i].credits !== undefined) return;
                state.accounts[i].credits = null;
                state.accounts[i].creditSegments = [];
                state.accounts[i].creditUnlimited = false;
                state.accounts[i].creditExpired = accountExpired;
                break;
              }
            }
            updateCreditCell(a.uid, null);
          })
          .finally(function () {
            if (runId !== state.creditRunId) return;
            state.creditRemaining = Math.max(0, state.creditRemaining - 1);
            settleBatch();
          });
      }
      accounts.forEach(function (a, idx) {
        setBuildTimeout(function () { queryAccount(a); }, idx * 200);
      });
    }

    function updateCreditCell(uid, credits, segments) {
      var cards = accountsPane.querySelectorAll('.wbs-card');
      var card = null;
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].getAttribute('data-uid') === uid) { card = cards[i]; break; }
      }
      if (!card) return;
      var elCredit = card.querySelector('.wbs-credit-cell');
      if (!elCredit) return;
      var account = null;
      for (var j = 0; j < state.accounts.length; j++) {
        if (state.accounts[j].uid === uid) { account = state.accounts[j]; break; }
      }
      elCredit.classList.remove('wbs-credit-hidden');
      if (typeof hideTokenTooltipWithin === 'function') hideTokenTooltipWithin(elCredit);
      elCredit.innerHTML = creditBlockHtml(credits, segments || [], account, accountMetaCellsHtml(account));
      updateHealthBadgeForCard(card, account);
      var cellSwitch = card.querySelector('.wbs-acc-switch');
      if (cellSwitch) cellSwitch.style.display = '';
    }

