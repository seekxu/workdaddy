    // 渲染账号列表
    function fmtDateTime(ts) {
      if (!ts) return '-';
      var d = new Date(ts);
      var p = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function fmtDateTimeSeconds(ts) {
      if (!ts) return '-';
      var d = new Date(ts);
      var p = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function fmtDate(ts) {
      if (!ts) return '-';
      var d = new Date(ts);
      var p = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }

    function fmtCredits(value) {
      if (value === null || value === undefined || value === '') return '-';
      var n = Number(value);
      if (!isFinite(n)) return '-';
      return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function fmtCreditExpiry(ts) {
      if (!ts) return '有效期未知';
      var diff = Number(ts) - Date.now();
      if (diff <= 0) return '已过期';
      var minute = 60 * 1000;
      var hour = 60 * minute;
      var day = 24 * hour;
      if (diff < hour) return '剩余 ' + Math.max(1, Math.ceil(diff / minute)) + ' 分钟';
      if (diff < day) return '剩余 ' + Math.ceil(diff / hour) + ' 小时';
      if (diff < 30 * day) return '剩余 ' + Math.ceil(diff / day) + ' 天';
      return '剩余 ' + Math.ceil(diff / day) + ' 天';
    }

    function creditTip(segment) {
      var amount = fmtCredits(segment.remaining) + ' 积分';
      var source = segment.source === 'meter' ? '基础用量'
        : segment.source === 'package' ? '赠送与加量包'
        : segment.source;
      var expiry = fmtCreditExpiry(segment.expiresAt);
      var expiryLine = segment.expiresAt
        ? '到期时间 ' + fmtDateTime(segment.expiresAt) + ' ' + expiry + ''
        : '到期时间 ' + expiry + '';
      return (source || '积分') + '\n' + amount + '\n' + expiryLine;
    }

    function creditSummaryTip(segment) {
      var accountName = segment.accountName || '未命名账号';
      var lines = creditTip(segment).split('\n');
      return (lines[0] || '积分') + '\n' + (lines[1] || '') + '\n' + (lines[2] || '') + '\n' + accountName;
    }

    function creditBarHtml(credits, segments) {
      var list = Array.isArray(segments) ? segments.filter(function (s) { return s && Number(s.remaining) > 0; }) : [];
      if (!list.length && Number(credits) > 0) {
        list = [{ remaining: Number(credits), total: Number(credits), expiresAt: null, source: '积分' }];
      }
      if (!list.length) return Number(credits) === 0 ? '' : '<div class="wbs-credit-empty">暂无可用积分</div>';
      var total = list.reduce(function (sum, s) { return sum + Math.max(0, Number(s.remaining) || 0); }, 0) || 1;
      var cells = list.map(function (segment) {
        var amount = Math.max(0, Number(segment.remaining) || 0);
        var weight = Math.max(0.008, amount / total);
        var tip = creditTip(segment);
        var attrTip = esc(tip).replace(/"/g, '&quot;');
        return '<span class="wbs-credit-segment" style="--wbs-credit-alpha:' + creditOpacity(segment.expiresAt ? (Number(segment.expiresAt) - Date.now()) / 86400000 : null).toFixed(5) + ';flex:' + weight.toFixed(4) + ' 1 0" data-tip="' + attrTip + '" aria-label="' + attrTip + '"></span>';
      }).join('');
      return '<div class="wbs-credit-bar" role="img" aria-label="积分到期分布">' + cells + '</div>';
    }

    function todayUsageHtml(a) {
      var usage = a && a.todayUsage;
      if (!usage || usage.synced !== true) return '';
      var used = Number(usage.used);
      if (!isFinite(used) || used <= 0) return '';
      return '<span class="wbs-usage-tag"><span>今日消耗</span>' + CREDIT_ICON + '<b>' + fmtCredits(used) + '</b></span>';
    }

    function accountStatusTagsHtml(a) {
      var tags = todayUsageHtml(a);
      return tags ? '<span class="wbs-account-tags">' + tags + '</span>' : '';
    }

    function checkinBadgeHtml(a) {
      var tag = checkinHtml(a);
      return tag ? '<span class="wbs-checkin-slot">' + tag + '</span>' : '';
    }

    function modelLimitKind(record) {
      return Number(record && record.reasonCode) === 6004
        ? wbsTranslateString('用量限制', WBS_LANGUAGE)
        : wbsTranslateString('频率限制', WBS_LANGUAGE);
    }

    function modelLimitResetLabel(record, unknown) {
      return wbsTranslateString('预计重置' + (unknown ? ' 时间未知' : ' '), WBS_LANGUAGE);
    }

    function modelRateLimitPopoverHtml(account) {
      var records = account && Array.isArray(account.modelRateLimits) ? account.modelRateLimits.filter(function (record) {
        return record && record.modelId;
      }) : [];
      var rows = records.map(function (record) {
        var name = String(record.modelName || record.modelId || '未知模型');
        var reset = record.resetAt ? Number(record.resetAt) : 0;
        var resetText = reset && isFinite(reset) ? fmtDateTimeSeconds(reset) : wbsTranslateString('时间未知', WBS_LANGUAGE);
        var remaining = reset && isFinite(reset) ? ' ' + wbsTranslateString(fmtCreditExpiry(reset), WBS_LANGUAGE) + '' : '';
        return '<div class="wbs-daily-detail wbs-model-rate-limit-detail"><i class="rate-limit"></i>' +
          '<span>' + modelLimitKind(record) + '</span><b class="wbs-model-rate-limit-model">' + esc(name) + '</b>' +
          '<span>' + modelLimitResetLabel(record, !reset) + '</span><b class="wbs-model-rate-limit-reset">' + esc(reset ? resetText + remaining : wbsTranslateString('时间未知', WBS_LANGUAGE)) + '</b></div>';
      }).join('');
      return '<div class="wbs-daily-popover-head"><strong>' + wbsTranslateString('模型限制', WBS_LANGUAGE) + '</strong><span>' + wbsTranslateString('账号状态', WBS_LANGUAGE) + '</span></div>' +
        (rows || '<div class="wbs-daily-popover-empty">' + wbsTranslateString('当前没有有效的模型限制记录', WBS_LANGUAGE) + '</div>');
    }

    function modelRateLimitSummaryPopoverHtml(accounts) {
      var groups = [];
      (Array.isArray(accounts) ? accounts : []).forEach(function (account) {
        var records = account && Array.isArray(account.modelRateLimits) ? account.modelRateLimits.filter(function (record) {
          return record && record.modelId;
        }) : [];
        if (!records.length) return;
        var accountName = accountDisplayName(account, state.mask);
        var rows = records.map(function (record) {
          var name = String(record.modelName || record.modelId || '未知模型');
          var reset = record.resetAt ? Number(record.resetAt) : 0;
          var hasReset = !!reset && isFinite(reset);
          var resetText = reset && isFinite(reset) ? fmtDateTimeSeconds(reset) : wbsTranslateString('时间未知', WBS_LANGUAGE);
          var remaining = reset && isFinite(reset) ? ' ' + wbsTranslateString(fmtCreditExpiry(reset), WBS_LANGUAGE) + '' : '';
          // 弹层只有 360px：模型名与解封时间必须分两行，否则长模型名会被右列
          // 的完整时间挤成 0 宽并溢出到相邻单元格上（视觉重叠）。
          return '<div class="wbs-model-rate-limit-summary-row">' +
            '<div class="wbs-model-rate-limit-summary-head"><b class="wbs-model-rate-limit-model">' + esc(name) + '</b><span class="wbs-model-rate-limit-kind">' + modelLimitKind(record) + '</span></div>' +
            '<div class="wbs-model-rate-limit-summary-meta"><span class="wbs-model-rate-limit-reset-label">' + modelLimitResetLabel(record, false) + '</span><b class="wbs-model-rate-limit-reset">' + esc(hasReset ? resetText + remaining : wbsTranslateString('时间未知', WBS_LANGUAGE)) + '</b></div>' +
            '</div>';
        }).join('');
        groups.push('<section class="wbs-model-rate-limit-account-group"><div class="wbs-model-rate-limit-account-head"><strong>' + esc(accountName) + '</strong><span>' + records.length + wbsTranslateString(' 个模型', WBS_LANGUAGE) + '</span></div>' + rows + '</section>');
      });
      return '<div class="wbs-daily-popover-head"><strong>' + wbsTranslateString('模型限制', WBS_LANGUAGE) + '</strong><span>' + wbsTranslateString('{n} 个账号', WBS_LANGUAGE).replace('{n}', groups.length) + '</span></div>' +
        (groups.join('') || '<div class="wbs-daily-popover-empty">' + wbsTranslateString('当前没有有效的模型限制记录', WBS_LANGUAGE) + '</div>');
    }

    // 账号卡片摘要行：剩余 / 手机（UIN） / 有效期至 / 今日消耗。
    // metaHtml 由 accountMetaCellsHtml 生成，插在「剩余」与右侧用量之间，
    // 让四项信息共用一行，卡片只剩「标题 + 摘要 + 进度条」，同样高度能多放账号。
    function creditBlockHtml(credits, segments, account, metaHtml) {
      var meta = metaHtml || '';
      var usage = accountStatusTagsHtml(account);
      function line(left, right) {
        return '<div class="wbs-credit-line">' + left + meta + (right || '') + '</div>';
      }
      // 服务端吊销 / 同链被其它产品持有：明确显示原因，引导重新登录该账号。
      if (account && account.authRejected === true) {
        var revokedLabel = account.authRejectedReason === 'foreign-chain' ? '需重新登录' : '凭据已吊销';
        return '<div class="wbs-credit-block">' +
          line('<div class="wbs-credit-left" title="' + escAttr(accountRevokedDetail(account)) + '"><span class="wbs-lbl">剩余</span><span class="wbs-credit-na">' + esc(revokedLabel) + '</span></div>') +
          '</div>';
      }
      // 登录身份过期：展示可诊断文案（token 被服务端拒绝时不伪造积分，也不整格隐藏）
      if (isIdentityExpired(account) || (account && account.creditExpired)) {
        return '<div class="wbs-credit-block">' +
          line('<div class="wbs-credit-left"><span class="wbs-lbl">剩余</span><span class="wbs-credit-na">登录身份过期</span></div>') +
          '</div>';
      }
      // 企业账号不限量（官方 getEnterpriseUsage 返回 limitNum === -1）
      if (account && account.creditUnlimited) {
        return '<div class="wbs-credit-block">' +
          line('<div class="wbs-credit-left"><span class="wbs-lbl">剩余</span><span class="wbs-credit-total">' + CREDIT_ICON + '<b>不限量</b></span></div>', usage) +
          '<div class="wbs-credit-hint">企业配额</div>' +
          '</div>';
      }
      if (credits === undefined) return '<div class="wbs-credit-block">' + line('<div class="wbs-credit-left"><span class="wbs-lbl">剩余</span><span class="wbs-credit-loading">读取中</span></div>', usage) + '</div>';
      if (credits === null) return '<div class="wbs-credit-block">' + line('<div class="wbs-credit-left"><span class="wbs-lbl">剩余</span><span class="wbs-credit-na">-</span></div>', usage) + '</div>';
      var staleMark = account && account.creditsStale === true ? '<span class="wbs-credit-na">已过期</span>' : '';
      return '<div class="wbs-credit-block">' +
        line('<div class="wbs-credit-left"><span class="wbs-lbl">剩余</span><span class="wbs-credit-total">' + CREDIT_ICON + '<b>' + fmtCredits(credits) + '</b></span>' + staleMark + '</div>', usage) +
        creditBarHtml(credits, segments) +
        '</div>';
    }

    // 摘要行里的手机号与有效期。渲染与刷新都走这里，避免两处拼一样的标签导致走形。
    function accountMetaCellsHtml(account) {
      if (!account) return '';
      var ts = tokenState(account.tokenExpiresAt, account, state.tokenRefreshAdvanceDays);
      var isUinMode = !account.phone;
      var idLbl = account.phone ? '手机' : (account.uin ? 'UIN' : '账号');
      var tokenTag = ts.tag ? '<span class="wbs-token-tag' + (ts.warn ? ' is-warn' : '') + '">' + esc(ts.tag) + '</span>' : '';
      return '<div class="wbs-mi wbs-phone-cell' + (isUinMode ? ' wbs-uin-cell' : '') + '">' +
        '<span class="wbs-lbl">' + idLbl + '</span><span class="wbs-val">' + esc(accountDisplayId(account, state.mask)) + '</span></div>' +
        '<div class="wbs-mi wbs-token-cell' + (ts.warn ? ' is-warn' : '') + (ts.renewing ? ' is-renewing' : '') + '" data-token-uid="' + escAttr(account.uid || '') + '">' +
        '<span class="wbs-lbl">有效期至</span><span class="wbs-val' + (ts.warn ? ' wbs-warn' : '') + '">' + esc(ts.label) + '</span>' + tokenTag + '</div>';
    }

    function nearestCreditExpiry(account) {
      var segments = account && Array.isArray(account.creditSegments) ? account.creditSegments : [];
      var nearest = Infinity;
      segments.forEach(function (segment) {
        if (!segment) return;
        var remaining = Number(segment.remaining);
        if (!isFinite(remaining) || remaining <= 0) return;
        if (segment.expiresAt === null || segment.expiresAt === undefined || segment.expiresAt === '') return;
        var expiresAt = Number(segment.expiresAt);
        if (isFinite(expiresAt) && expiresAt < nearest) nearest = expiresAt;
      });
      return nearest;
    }

    // 积分存量排序取值：不限量视为最大，读不到余额的账号排最后。
    function accountCreditStock(account) {
      if (!account) return -1;
      if (account.creditUnlimited) return Infinity;
      var credits = account.credits;
      if (credits === null || credits === undefined || credits === '') return -1;
      var value = Number(credits);
      return isFinite(value) ? value : -1;
    }

    // 账号卡片顺序：当前账号固定置顶，身份过期排在有效账号后，其余按所选口径排序。
    // 积分过期排序（默认）取每张卡积分分段里最近的到期时间，越早越前；
    // 积分存量排序按剩余积分从高到低，不限量排最前。
    function sortAccountsByCreditExpiry(preserveOrder) {
      var byStock = state.accountSortMode === 'stock';
      state.accounts = state.accounts.map(function (account, index) {
        return {
          account: account,
          index: index,
          isCurrent: !!(state.current && account && account.uid === state.current.uid),
          expired: !!(isIdentityExpired(account) || account.creditExpired),
          expiresAt: nearestCreditExpiry(account),
          stock: accountCreditStock(account),
        };
      }).sort(function (a, b) {
        // 当前正在使用的账号始终置顶，即使它已经过期或积分较低。
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        // 身份过期始终排在有效账号后；后台刷新仅调整分组，避免积分变化导致跳动。
        if (a.expired !== b.expired) return a.expired ? 1 : -1;
        if (preserveOrder) return a.index - b.index;
        if (byStock) {
          if (a.stock !== b.stock) return b.stock - a.stock;
          return a.index - b.index;
        }
        // 按积分到期时间升序，无到期信息排最后
        if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
        return a.index - b.index;
      }).map(function (item) { return item.account; });
    }

    function reorderAccountCards() {
      var list = accountsPane.querySelector('.wbs-acct-list');
      if (!list) return;
      var cards = {};
      list.querySelectorAll('.wbs-card').forEach(function (card) {
        cards[card.getAttribute('data-uid')] = card;
      });
      state.accounts.forEach(function (account) {
        var card = cards[account.uid];
        if (card) list.appendChild(card);
      });
    }

    function mergeAccountSnapshot(previous, incoming) {
      var byUid = new Map();
      (incoming || []).forEach(function (account) {
        account = Object.assign({}, account);
        if (isIdentityExpired(account) || account.creditExpired === true) {
          account.credits = null;
          account.creditSegments = [];
          account.creditUnlimited = false;
          account.creditExpired = true;
        }
        byUid.set(account.uid, account);
      });
      var merged = [];
      previous.forEach(function (cached) {
        var account = byUid.get(cached.uid);
        if (!account) return; // 删除的账号不能被缓存复活。
        var identityExpired = isIdentityExpired(account);
        var creditExpired = account.creditExpired === true;
        ['credits', 'creditSegments', 'creditUnlimited', 'dailyProgress', 'growthTodayActive'].forEach(function (key) {
          if (account[key] === undefined && cached[key] !== undefined) account[key] = cached[key];
        });
        // An expired identity must never inherit a previous balance. The
        // creditExpired marker is only carried by an explicit fresh response;
        // otherwise a later metadata refresh may retry a recovered account.
        if (identityExpired || creditExpired) {
          account.credits = null;
          account.creditSegments = [];
          account.creditUnlimited = false;
          account.creditExpired = true;
        } else if (account.creditExpired === undefined) {
          account.creditExpired = false;
        }
        if (!isKnownActivityStreak(account.activityStreak) && isKnownActivityStreak(cached.activityStreak)) {
          account.activityStreak = cached.activityStreak;
        }
        merged.push(account);
        byUid.delete(cached.uid);
      });
      byUid.forEach(function (account) { merged.push(account); });
      return merged;
    }

    var WORKBUDDY_CAT_MARK = '__WBS_BUDDY_MARK__';

    function dailyProgressLabel(progress) {
      if (!progress) return '成长计划读取中';
      if (progress.status !== 'ready') return '成长计划暂不可用';
      var growth = progress.growth || {};
      var cat = progress.cat || {};
      var actions = progress.actions || {};
      var gacha = actions.gacha || {};
      var lottery = actions.lottery || {};
      var catText = cat.state === 'locked' || cat.available === false ? 'Buddy 尚未解锁'
        : cat.state === 'needs_selection' ? 'Buddy 未选择'
        : cat.state === 'arrived' ? 'Buddy 待领取礼物'
        : cat.state === 'traveling' ? 'Buddy 旅行中'
        : cat.dailyLimitReached ? 'Buddy 今日旅行已完成'
        : 'Buddy 未派出';
      return '成长任务 ' + (Number(growth.completed) || 0) + '/' + (Number(growth.total) || 0) +
        ' 开启盲盒 ' + (Number(gacha.count) || 0) + ' 次 待抽奖 ' + (Number(lottery.count) || 0) + ' 次 ' + catText;
    }

    function isDailyCatSent(cat) {
      return !!cat && (cat.dailyLimitReached === true || cat.state === 'traveling' || cat.state === 'arrived');
    }

    function dailyCatVessel(checkedToday, small) {
      var level = checkedToday ? '100.00%' : '0.00%';
      return '<span class="wbs-daily-vessel' + (small ? ' wbs-daily-cat-status-icon' : '') + (checkedToday ? ' is-checked-in' : ' is-empty') + '" aria-hidden="true" style="--wbs-liquid-level:' + level + ';--wbs-workbuddy-cat:url(' + WORKBUDDY_CAT_MARK + ')">' +
        '<span class="wbs-daily-liquid"></span><span class="wbs-daily-cat-mark"></span></span>';
    }

    function dailyRingsHtml(account) {
      if (!CAPS.growthDaily) return '';
      var progress = account && account.dailyProgress;
      var label = dailyProgressLabel(progress);
      return '<button type="button" class="wbs-daily-rings' + (isGrowthActiveToday(account) ? ' is-login-today' : '') + '" tabindex="0" aria-label="' + escAttr(label) + '" aria-controls="wbs-status-popover" aria-expanded="false" data-uid="' + escAttr(account.uid) + '">' +
        activityStreakHtml(account) + '</button>';
    }

    function formatDailyTravelCountdown(arriveAt, now) {
      var remaining = Math.max(0, Math.ceil((Number(arriveAt) - Number(now || Date.now())) / 1000));
      if (!isFinite(remaining) || remaining <= 0) return '';
      var hours = Math.floor(remaining / 3600);
      var minutes = Math.floor((remaining % 3600) / 60);
      var seconds = remaining % 60;
      var pad = function (value) { return String(value).padStart(2, '0'); };
      if (WBS_LANGUAGE === 'en') return (hours > 0 ? hours + ':' : '') + pad(minutes) + ':' + pad(seconds);
      return (hours > 0 ? hours + '小时 ' : '') + pad(minutes) + '分 ' + pad(seconds) + '秒';
    }

    function dailyTravelCountdownText(arriveAt, now) {
      var countdown = formatDailyTravelCountdown(arriveAt, now);
      if (!countdown) return WBS_LANGUAGE === 'en' ? 'Returning soon' : '即将归来';
      return WBS_LANGUAGE === 'en' ? 'Traveling, ' + countdown + ' remaining' : '旅行中 剩余 ' + countdown;
    }

    function dailyCatDetail(cat, now) {
      if (!cat || cat.state === 'unknown') return '状态暂不可用';
      if (cat.state === 'locked' || cat.available === false) return '解锁 Buddy 后可使用';
      if (cat.state === 'needs_selection') return '未选择当前 Buddy';
      if (cat.state === 'arrived') {
        var giftReward = cat.reward || {};
        var giftParts = [];
        if (Number(giftReward.credits) > 0) giftParts.push(Number(giftReward.credits) + ' Credits');
        if (Number(giftReward.energy) > 0) giftParts.push(Number(giftReward.energy) + ' 能量');
        return '待领取礼物' + (giftParts.length ? ' ' + giftParts.join(' ') : '');
      }
      if (cat.state === 'traveling') {
        if (cat.arriveAt) return dailyTravelCountdownText(cat.arriveAt, now);
        return '旅行中';
      }
      if (cat.dailyLimitReached) return '今日旅行已完成';
      return '未派出';
    }

    function dailyCatTravelIcon(cat) {
      return dailyCatVessel(isDailyCatSent(cat), true);
    }

    function formatGrowthTaskDeadline(value) {
      if (!value) return '长期有效';
      var date = new Date(value);
      if (isNaN(date.getTime())) return String(value).slice(0, 32);
      var pad = function (part) { return String(part).padStart(2, '0'); };
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function sortGrowthTasks(tasks) {
      return (Array.isArray(tasks) ? tasks : []).map(function (task, index) {
        var completed = task && (task.state === 'completed' || task.state === 'claimed');
        var deadline = task && task.deadline ? Date.parse(task.deadline) : NaN;
        return { task: task, index: index, completed: completed, deadline: isFinite(deadline) ? deadline : Infinity };
      }).sort(function (left, right) {
        if (left.completed !== right.completed) return left.completed ? 1 : -1;
        if (!left.completed && left.deadline !== right.deadline) return left.deadline - right.deadline;
        return left.index - right.index;
      }).map(function (item) { return item.task; });
    }

    function growthTaskRewardHtml(task) {
      var reward = task && task.reward || {};
      var parts = [];
      if (Number(reward.credits) > 0) parts.push(Number(reward.credits) + ' Credits');
      if (Number(reward.energy) > 0) parts.push(Number(reward.energy) + ' 能量');
      if (reward.buddy === true) parts.push('Buddy');
      if (!parts.length) return '<span class="wbs-growth-reward-tag is-empty">无奖励信息</span>';
      return '<span class="wbs-growth-reward-tags">' + parts.map(function (part) {
        return '<span class="wbs-growth-reward-tag">' + esc(part) + '</span>';
      }).join('') + '</span>';
    }

    var GROWTH_TIER_NAMES = { '7d': '入门档', '14d': '进阶档', '28d': '巅峰档' };
    var GROWTH_TIER_DEFAULTS = [{ key: '7d', days: 7 }, { key: '14d', days: 14 }, { key: '28d', days: 28 }];
    var GROWTH_TIER_CLAIMABLE = ['available', 'claimable', 'completed', 'unlocked'];

    function growthStreakTierRewardText(tier) {
      var parts = [];
      var credits = Math.max(0, Number(tier && tier.credit) || 0);
      var energy = Math.max(0, Number(tier && tier.energy) || 0);
      var cards = Math.max(0, Number(tier && tier.cards) || 0);
      var chances = Math.max(0, Number(tier && tier.chances) || 0);
      if (credits > 0) parts.push(credits + ' Credits');
      if (energy > 0) parts.push(energy + ' 能量');
      if (cards > 0) parts.push(cards + ' 补登卡');
      if (chances > 0) parts.push(chances + ' 抽奖');
      return parts.join(' ');
    }

    // One streak tier row. Claimable tiers show the pending reward plus a direct
    // claim button; the button is disabled while that tier's request is running.
    function growthStreakTierHtml(tier, index, options) {
      var opts = options || {};
      var fallback = GROWTH_TIER_DEFAULTS[index] || GROWTH_TIER_DEFAULTS[0];
      var key = String(tier && (tier.key || tier.tier) || fallback.key);
      var days = Math.max(1, Number(tier && tier.days) || Number(key.replace(/\D/g, '')) || fallback.days);
      var status = String(tier && tier.status || 'locked');
      var claimable = GROWTH_TIER_CLAIMABLE.indexOf(status) >= 0;
      var claimingKey = claimable && opts.uid ? String(opts.uid) + ':' + key : '';
      var claiming = !!(claimingKey && opts.claiming && opts.claiming[claimingKey]);
      var reward = claimable ? growthStreakTierRewardText(tier) : '';
      var result = status === 'claimed' ? '已领取'
        : claimable ? (reward || '可领取')
        : '还差 ' + Math.max(0, days - (Number(opts.progressDays) || 0)) + ' 天';
      var button = claimable
        ? '<button type="button" class="wbs-growth-tier-claim"' + (claiming ? ' disabled aria-disabled="true"' : '') +
          ' data-wbs-streak-claim="' + escAttr(key) + '" title="' + escAttr(claiming ? '领取中' : '领取该档连续登录奖励') + '">' +
          (claiming ? '领取中' : '领取') + '</button>'
        : '';
      return '<div class="wbs-growth-tier' + (status === 'claimed' ? ' is-claimed' : '') + (claimable ? ' is-claimable' : '') + '">' +
        '<span>' + esc(GROWTH_TIER_NAMES[key] || key) + '</span><em>' + days + ' 天</em>' +
        '<b' + (reward ? ' title="' + escAttr(reward) + '"' : '') + '>' + esc(result) + '</b>' + button + '</div>';
    }

    function dailyProgressPopoverHtml(account) {
      var progress = account && account.dailyProgress;
      var uid = account && String(account.uid);
      var refreshing = !!(uid && state.dailyProgressRefreshing[uid]);
      var refreshFailed = !!(uid && state.dailyProgressRefreshErrors[uid]);
      var time = progress && progress.fetchedAt ? new Date(progress.fetchedAt) : null;
      var pad = function (value) { return String(value).padStart(2, '0'); };
      var refreshedAt = time && !isNaN(time.getTime()) ? pad(time.getHours()) + ':' + pad(time.getMinutes()) + ':' + pad(time.getSeconds()) : '尚未刷新';
      var spinner = refreshing ? '<i class="wbs-daily-refresh-spinner" aria-hidden="true"></i>' : '';
      var head = '<div class="wbs-daily-popover-head"><strong>成长计划</strong><span class="wbs-daily-popover-head-actions"><span class="wbs-daily-refresh-time">' + spinner + (time ? '刷新于 ' : '') + refreshedAt + '</span><button type="button" class="wbs-daily-popover-close" data-wbs-daily-close title="关闭成长计划" aria-label="关闭成长计划"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></span></div>';
      if (!progress) return head + '<div class="wbs-daily-popover-empty">正在刷新成长计划与 Buddy 旅行状态</div>';
      if (progress.status !== 'ready') return head + '<div class="wbs-daily-popover-empty">刷新失败 移开后再次悬浮即可重试</div>';
      var growth = progress.growth || {};
      var cat = progress.cat || {};
      var actions = progress.actions || {};
      var gacha = actions.gacha || {};
      var lottery = actions.lottery || {};
      var streak = progress.streak || {};
      var refreshError = refreshFailed ? '<div class="wbs-daily-refresh-error">本次刷新失败 当前展示上次结果</div>' : '';
      var actionCount = function (action) {
        return action && action.available !== false && Number.isFinite(Number(action.count)) ? Math.max(0, Number(action.count)) + ' 次' : '读取失败';
      };
      var growthTasks = sortGrowthTasks(growth.tasks);
      var claimedExpanded = !!state.dailyClaimedExpanded[uid];
      var claimedTasks = growthTasks.filter(function (task) { return task && task.state === 'claimed'; });
      var visibleTasks = growthTasks.filter(function (task) { return !task || task.state !== 'claimed'; });
      var growthTaskState = function (task) {
        return task.state === 'claimed' ? '已领取'
          : task.state === 'completed' ? '已完成'
          : task.state === 'not_accepted' ? '未接取'
          : '进行中';
      };
      var renderGrowthTask = function (task) {
        var current = Math.max(0, Number(task.current) || 0);
        var target = Math.max(1, Number(task.target) || 1);
        var stateName = growthTaskState(task);
        var taskCode = String(task.taskCode || '');
        var stateControl = task.state === 'not_accepted' && taskCode
          ? '<button type="button" class="wbs-growth-task-action" data-wbs-growth-official>去完成</button>'
          : '<b>' + esc(stateName) + '</b>';
        var taskTag = task.tag ? '<span class="wbs-growth-task-tag">' + esc(task.tag) + '</span>' : '';
        var guide = task.guide ? '<div class="wbs-growth-task-guide">' + esc(task.guide) + '</div>' : '';
        return '<div class="wbs-growth-task-row is-' + escAttr(task.state || 'in_progress') + '">' +
          '<div class="wbs-growth-task-title"><i aria-hidden="true"></i><span>' + esc(task.title || '未识别任务') + '</span>' +
          taskTag + '<div class="wbs-growth-task-state">' + stateControl + '</div></div>' + guide +
          '<div class="wbs-growth-task-meta"><span class="wbs-growth-task-progress"><label>进度</label>' + current + ' / ' + target + '</span>' +
          '<span><label>截止</label>' + esc(formatGrowthTaskDeadline(task.deadline)) + '</span>' +
          '<span class="wbs-growth-task-reward"><label>奖励</label>' + growthTaskRewardHtml(task) + '</span></div></div>';
      };
      var claimedToggle = claimedTasks.length ? '<button type="button" class="wbs-growth-claimed-toggle" data-wbs-claimed-toggle aria-expanded="' + claimedExpanded + '"><span>' +
        (claimedExpanded ? '收起已领取' : '展开已领取') + '</span><em> ' + claimedTasks.length + '</em></button>' : '';
      var taskListHtml = '<div class="wbs-growth-task-section">' +
        '<div class="wbs-growth-task-head"><span><i class="growth" aria-hidden="true"></i>成长任务</span><em>' + (Number(growth.completed) || 0) + ' / ' + (Number(growth.total) || growthTasks.length) + '</em></div>' +
        '<div class="wbs-growth-task-list">' + visibleTasks.map(renderGrowthTask).join('') + claimedToggle +
        (claimedExpanded ? claimedTasks.map(renderGrowthTask).join('') : '') + '</div></div>';
      var gachaButton = Number(gacha.count) > 0
        ? '<button type="button" class="wbs-growth-task-action wbs-daily-action-button" data-wbs-growth-official>去官网开启</button>' : '';
      var lotteryButton = Number(lottery.count) > 0
        ? '<button type="button" class="wbs-growth-task-action wbs-daily-action-button" data-wbs-growth-official>去官网抽奖</button>' : '';
      var actionHtml = '<div class="wbs-daily-actions">' +
        '<div class="wbs-daily-action"><span>开启盲盒</span><b>' + esc(actionCount(gacha)) + '</b>' + gachaButton + '</div>' +
        '<div class="wbs-daily-action"><span>待抽奖</span><b>' + esc(actionCount(lottery)) + '</b>' + lotteryButton + '</div>' +
        '</div>';
      var tiers = Array.isArray(streak.tiers) && streak.tiers.length ? streak.tiers : GROWTH_TIER_DEFAULTS;
      var progressDays = Number.isFinite(Number(streak.progressDays)) ? Math.max(0, Number(streak.progressDays)) : Math.max(0, Number(streak.days) || 0);
      var tierHtml = tiers.map(function (tier, index) {
        return growthStreakTierHtml(tier, index, { uid: uid, progressDays: progressDays, claiming: state.streakClaiming });
      }).join('');
      var streakDays = Number.isSafeInteger(streak.days) && streak.days >= 0 ? streak.days : null;
      var makeupCards = Number.isFinite(Number(streak.makeupCards)) ? Math.max(0, Number(streak.makeupCards)) : null;
      var loginRewards = '<div class="wbs-growth-rewards"><div class="wbs-growth-rewards-head"><span>连续登录 ' + (streakDays === null ? '读取失败' : streakDays + ' 天') + '</span>' +
        (makeupCards === null ? '' : '<em>补登卡 ' + makeupCards + ' 张</em>') + '</div>' + tierHtml + '</div>';
      var countdownAt = cat.state === 'traveling' && Number(cat.arriveAt) > 0 ? Number(cat.arriveAt) : null;
      var countdownAttr = countdownAt ? ' data-wbs-travel-countdown="' + countdownAt + '"' : '';
      var buddyUnlockButton = cat.state === 'locked'
        ? '<button type="button" class="wbs-growth-task-action" data-wbs-growth-official>去官网解锁 Buddy</button>'
        : '';
      var travelClaimButton = cat.state === 'arrived'
        ? '<button type="button" class="wbs-growth-task-action wbs-travel-claim" data-wbs-growth-official>去官网领取</button>'
        : '';
      var travelDepartButton = cat.state === 'idle' && cat.activeBuddy === true && !cat.dailyLimitReached && cat.available !== false
        ? '<button type="button" class="wbs-growth-task-action wbs-travel-depart" data-wbs-growth-official>去官网派出</button>'
        : '';
      var buddyPicker = cat.state === 'needs_selection'
        ? '<div class="wbs-buddy-picker"><button type="button" class="wbs-growth-task-action" data-wbs-growth-official>去官网选择 Buddy</button></div>'
        : '';
      return head +
        taskListHtml +
        '<div class="wbs-daily-detail cat-row"><i class="cat"></i><span>Buddy 旅行</span><div class="wbs-daily-cat-value">' + dailyCatTravelIcon(cat) + '<b' + countdownAttr + '>' + esc(dailyCatDetail(cat)) + '</b>' + buddyUnlockButton + travelClaimButton + travelDepartButton + '</div></div>' + buddyPicker +
        actionHtml + loginRewards + refreshError;
    }

    function updateDailyProgressCells() {
      if (!accountsPane || !CAPS.growthDaily) return;
      var cards = accountsPane.querySelectorAll('.wbs-card');
      for (var i = 0; i < cards.length; i++) {
        var uid = cards[i].getAttribute('data-uid');
        var account = state.accounts.filter(function (item) { return String(item.uid) === String(uid); })[0];
        if (!account) continue;
        var nameGroup = cards[i].querySelector('.wbs-name-group');
        var existing = cards[i].querySelector('.wbs-daily-rings');
        if (existing) {
          existing.setAttribute('aria-label', dailyProgressLabel(account.dailyProgress));
          existing.classList.toggle('is-login-today', isGrowthActiveToday(account));
          existing.innerHTML = activityStreakHtml(account);
        }
        else if (nameGroup) {
          var checkinSlot = nameGroup.querySelector('.wbs-checkin-slot');
          if (checkinSlot) checkinSlot.insertAdjacentHTML('beforebegin', dailyRingsHtml(account));
          else nameGroup.insertAdjacentHTML('beforeend', dailyRingsHtml(account));
        }
      }
    }

    function refreshDailyProgressAccount(uid) {
      uid = String(uid || '');
      if (!uid || dailyProgressRefreshPromises[uid]) return dailyProgressRefreshPromises[uid];
      state.dailyProgressRefreshing[uid] = true;
      delete state.dailyProgressRefreshErrors[uid];
      if (refreshDailyProgressPopover) refreshDailyProgressPopover(uid);
      var request = api('/api/growth/daily-progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uids: [uid], force: true }),
      }).then(function (response) {
        var result = response && Array.isArray(response.results) && response.results[0];
        if (!result || result.status !== 'ready') throw new Error('growth refresh unavailable');
        var account = state.accounts.filter(function (item) { return String(item.uid) === uid; })[0];
        if (account && (!account.dailyProgress || Number(result.fetchedAt) >= Number(account.dailyProgress.fetchedAt || 0))) {
          if ((!result.streak || result.streak.status !== 'ready') && account.dailyProgress && account.dailyProgress.streak) {
            result = Object.assign({}, result, { streak: account.dailyProgress.streak });
            state.dailyProgressRefreshErrors[uid] = true;
          }
          account.dailyProgress = result;
        }
      }).catch(function () {
        state.dailyProgressRefreshErrors[uid] = true;
      }).finally(function () {
        delete state.dailyProgressRefreshing[uid];
        delete dailyProgressRefreshPromises[uid];
        if (!alive) return;
        updateDailyProgressCells();
        if (refreshDailyProgressPopover) refreshDailyProgressPopover(uid);
      });
      dailyProgressRefreshPromises[uid] = request;
      return request;
    }

    var streakClaimPromises = {};
    // Claim a streak tier reward directly into the account that owns it. One
    // request per account+tier so double clicks cannot spend a second chance.
    function claimStreakTierReward(uid, tier) {
      uid = String(uid || '');
      tier = String(tier || '');
      if (!uid || ['7d', '14d', '28d'].indexOf(tier) < 0) return Promise.resolve();
      var key = uid + ':' + tier;
      if (streakClaimPromises[key]) return streakClaimPromises[key];
      state.streakClaiming[key] = true;
      if (refreshDailyProgressPopover) refreshDailyProgressPopover(uid);
      var request = api('/api/growth/streak/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: uid, tier: tier }),
      }).then(function (result) {
        var target = state.accounts.filter(function (item) { return String(item.uid) === uid; })[0];
        if (target && result && result.streak && result.streak.status === 'ready' && target.dailyProgress) {
          target.dailyProgress = Object.assign({}, target.dailyProgress, { streak: result.streak });
        } else {
          state.dailyProgressRefreshErrors[uid] = true;
        }
        toast(result && result.alreadyClaimed ? '本月已领取奖励' : '连续登录奖励已领取', false, root);
        if (result && Number(result.credits) > 0) refreshCreditForAccount(uid);
        // Wait for an older refresh to finish, then fetch all reward counters again.
        var previous = dailyProgressRefreshPromises[uid];
        Promise.resolve(previous).then(function () { if (alive) refreshDailyProgressAccount(uid); });
      }).catch(function (error) {
        toast(error && error.message || '连续登录奖励领取失败', true, root);
      }).finally(function () {
        delete state.streakClaiming[key];
        delete streakClaimPromises[key];
        if (!alive) return;
        updateDailyProgressCells();
        if (refreshDailyProgressPopover) refreshDailyProgressPopover(uid);
      });
      streakClaimPromises[key] = request;
      return request;
    }

    function fetchDailyProgressForAccounts(force) {
      if (!alive || !state.open || !CAPS.accounts || !CAPS.growthDaily || !state.accounts.length) return;
      var runId = ++state.dailyProgressRunId;
      var uids = state.accounts.map(function (account) { return account.uid; });
      return api('/api/growth/daily-progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uids: uids, force: force === true }),
      }).then(function (response) {
        if (!alive || !state.open || runId !== state.dailyProgressRunId) return;
        var byUid = {};
        (response && Array.isArray(response.results) ? response.results : []).forEach(function (result) { byUid[result.uid] = result; });
        state.accounts.forEach(function (account) {
          var incoming = byUid[account.uid];
          var canReplace = incoming && (incoming.status === 'ready' || !account.dailyProgress || account.dailyProgress.status !== 'ready');
          if (canReplace && (!account.dailyProgress || Number(incoming.fetchedAt) >= Number(account.dailyProgress.fetchedAt || 0))) account.dailyProgress = incoming;
        });
        updateDailyProgressCells();
      }).catch(function () {
        if (!alive || !state.open || runId !== state.dailyProgressRunId) return;
        state.accounts.forEach(function (account) {
          if (!account.dailyProgress) account.dailyProgress = { status: 'unavailable', fetchedAt: Date.now() };
        });
        updateDailyProgressCells();
      });
    }

    function accountCardLayoutKey() {
      // 积分/签到刷新不应重建切换按钮，保留焦点和两击确认状态。
      // 但身份失效/恢复会改变操作按钮形态（复制账号 ↔ 切换），必须进键：
      // 另一产品重新登录并镜像新凭据后，只刷新徽标会把卡片显示成「健康」却仍停在复制按钮上。
      var rows = state.accounts.map(function (a) {
        var attempt = a.tokenRefreshAttempt || null;
        return [a.uid, a.nickname, a.phone, a.uin, a.type, a.enterpriseName, a.tokenExpiresAt, a.authValid,
          isIdentityExpired(a), a.authRejected === true, a.creditExpired === true,
          attempt ? attempt.at : '', attempt ? attempt.ok === true : ''];
      }).sort(function (a, b) { return String(a[0]).localeCompare(String(b[0])); });
      return JSON.stringify([state.current && state.current.uid, tokenAdvanceDays(state.tokenRefreshAdvanceDays), rows]);
    }

