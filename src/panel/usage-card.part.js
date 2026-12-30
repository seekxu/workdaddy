    // ===== 每条回答末尾的指标卡 =====
    // 每条回答都有一张「本轮指标」；「会话指标」与模型表挂在最后一轮。
    // 流式中的这一轮用 liveTurn 先出卡，不再等回答写完才出现。
    function usageMessageTurn(state, messageId) {
      var turns = state && state.turns || [];
      if (!messageId) return null;
      for (var i = 0; i < turns.length; i++) {
        if (turns[i] && turns[i].lastAssistantId === messageId) return turns[i];
      }
      if (state && state.liveTurn && state.liveTurn.lastAssistantId === messageId) return state.liveTurn;
      return null;
    }
    function usageMessageDuration(turn) {
      if (!turn) return 0;
      // 流式期间「耗时」是已经跑了多久，每秒都在涨，不是 0。
      var finished = usageNumber(turn.finishedAt) || (turn.streaming ? Date.now() : 0);
      var userStarted = usageNumber(turn.userStartedAt);
      var wall = finished > 0 && userStarted > 0 && finished > userStarted ? finished - userStarted : 0;
      var duration = wall > 0 ? wall : usageNumber(turn.durationMs);
      if (!duration && finished > usageNumber(turn.startedAt)) duration = finished - usageNumber(turn.startedAt);
      return duration;
    }
    function usageMessageStat(label, value, key) {
      var stat = el('span', 'wbs-message-usage-stat');
      if (key) stat.setAttribute('data-wbs-stat', key);
      stat.appendChild(el('span', 'wbs-message-usage-stat-label', label));
      stat.appendChild(el('strong', 'wbs-message-usage-stat-value', value || '—'));
      return stat;
    }
    function usageMessageStatLine(turn, metrics, last, prefix) {
      var line = el('div', 'wbs-message-usage-line');
      var speed = usageTurnSpeedValue(turn);
      // 流式刚开始还不够算速度时不要借上一条回答的读数：宁可空着，
      // 也不把上一轮的速度当成本轮（那会让「本轮指标」在开头几秒说假话）。
      if (speed === null && last && metrics && !turn.streaming) speed = metrics.lastTps;
      line.appendChild(usageMessageStat('Token', formatUsageTokens(turn.tokens), prefix + '-token'));
      line.appendChild(usageMessageStat('积分', turn.creditKnown ? usageCreditText(turn.credit) : '—', prefix + '-credit'));
      line.appendChild(usageMessageStat('速度', speed !== null ? formatUsageSpeed(speed) : '—', prefix + '-speed'));
      var duration = usageMessageDuration(turn);
      line.appendChild(usageMessageStat('耗时', duration > 0 ? formatUsageDuration(duration) : '—', prefix + '-duration'));
      return line;
    }
    // 排序看真实对话次数（越常用的模型越靠前）；次数本身显示在每行模型名下方第二行。
    function usageMessageModels(state) {
      var models = state && state.models || [];
      return models.slice().sort(function (a, b) {
        return (usageNumber(b.calls) - usageNumber(a.calls)) || (usageNumber(b.tokens) - usageNumber(a.tokens));
      });
    }
