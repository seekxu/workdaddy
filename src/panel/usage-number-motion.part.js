    // ===== 数字刷新动效：上下滚字 =====
    // 每次刷新只换这一格的文字，但数值一变就让旧数往上滚出、新数从下面滚进
    // （数值变小则方向相反）。只做纵向位移、不做放大：行高与列宽都不动，
    // 五列数字始终落在同一条竖线上。
    // 全局动效开关、低负载、系统「减弱动态效果」任一命中就直接落最终值。
    function usageStatMotionEnabled() {
      try {
        var root = document.documentElement;
        if (root.getAttribute('data-wbs-usage-motion') === 'off') return false;
        if (root.getAttribute('data-wbs-lite') === '1') return false;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
      } catch (_) {}
      return true;
    }
    // 滚字容器：一行里混排「静态字符」与「滚动位」。静态字符（单位 K、百分号、
    // 小数点、空格、× ）原样留在文档流里，只有值变了的数字位才会滚。
    // 不放在文字节点里直接位移，是因为那样得靠 overflow:hidden 裁剪，
    // 而 hidden 会把 inline-block 的基线改成下边距边，数字会整体抬高两三像素。
    function usageStatRollWrap(node, create) {
      var first = node && node.firstElementChild;
      if (first && first.classList && first.classList.contains('wbs-stat-roll')) return first;
      if (!create) return null;
      var wrap = el('span', 'wbs-stat-roll');
      node.textContent = '';
      node.appendChild(wrap);
      return wrap;
    }
    // 收尾监听按版本号重绑：热更新前创建的旧容器里挂着上一版监听，
    // 那版认的是「整串」时的 to 节点，永远不会清掉逐位的旧数层。
    var WBS_STAT_ROLL_BIND = 2;
    function usageStatBindRoll(wrap) {
      if (!wrap || wrap._wbsRollBind === WBS_STAT_ROLL_BIND) return;
      if (wrap._wbsRollEnd) wrap.removeEventListener('animationend', wrap._wbsRollEnd);
      var handler = function (event) {
        var to = event.target;
        var cell = to && to.parentNode;
        if (!cell || !cell.classList || !cell.classList.contains('wbs-stat-cell')) return;
        if (!to.classList || !to.classList.contains('wbs-stat-roll-to')) return;
        cell.classList.remove('is-up');
        var done = cell.querySelector('.wbs-stat-roll-from');
        if (done) done.remove();
      };
      wrap._wbsRollEnd = handler;
      wrap._wbsRollBind = WBS_STAT_ROLL_BIND;
      wrap.addEventListener('animationend', handler);
    }
    // 单一位：新数在文档流里定宽定高，旧数是叠上去的一层绝对定位副本。
    // 方向统一向上（旧数往上滚出、新数从下面滚进）：计数器只朝一个方向翻，
    // 数值回落时也照样往上走，视线不会被来回换向拽住。
    function usageStatRollCell(previous, next) {
      var cell = el('span', 'wbs-stat-cell is-up');
      var to = el('span', 'wbs-stat-roll-to');
      to.textContent = next;
      cell.appendChild(to);
      var from = el('span', 'wbs-stat-roll-from');
      from.setAttribute('aria-hidden', 'true');
      from.textContent = previous;
      cell.appendChild(from);
      return cell;
    }
    // 按「数字串 / 非数字串」切分：240.8K → ['240.8', 'K']，×3 → ['×', '3']。
    // 只让数字串参与逐位比较，单位与符号永远原地不动。
    function usageStatRollTokens(text) {
      var source = String(text === null || text === undefined ? '' : text);
      var out = [];
      var re = /\d+(?:[.,]\d+)*/g;
      var last = 0;
      var hit;
      while ((hit = re.exec(source)) !== null) {
        if (hit.index > last) out.push({ number: false, value: source.slice(last, hit.index) });
        out.push({ number: true, value: hit[0] });
        last = hit.index + hit[0].length;
      }
      if (last < source.length) out.push({ number: false, value: source.slice(last) });
      return out;
    }
    function usageStatRollSameShape(prevTokens, nextTokens) {
      if (prevTokens.length !== nextTokens.length) return false;
      for (var i = 0; i < prevTokens.length; i++) {
        if (prevTokens[i].number !== nextTokens[i].number) return false;
      }
      return true;
    }
    // 一个数字串里逐位比较：位数没变就只滚变了的那些位，
    // 位数变了（9.9K → 10.2K）没法逐位对齐，整串滚一次。
    function usageStatRollNumber(wrap, previous, next) {
      if (previous.length !== next.length) {
        wrap.appendChild(usageStatRollCell(previous, next));
        return;
      }
      for (var i = 0; i < next.length; i++) {
        var before = previous.charAt(i);
        var after = next.charAt(i);
        if (before === after) wrap.appendChild(document.createTextNode(after));
        else wrap.appendChild(usageStatRollCell(before, after));
      }
    }
    // previous 是这一格上一次显示的文字，next 是这次的文字。
    // 只重画真正变化的那几个数字位：未变的位、单位、小数点全部原样输出，
    // 所以「240.8K → 240.9K」只有一个字符在动，不是整串跟着抖。
    function usageStatRollText(node, previous, next) {
      var prev = String(previous === null || previous === undefined ? '' : previous);
      var text = String(next === null || next === undefined ? '' : next);
      var wrap = usageStatRollWrap(node, true);
      usageStatBindRoll(wrap);
      var prevTokens = usageStatRollTokens(prev);
      var nextTokens = usageStatRollTokens(text);
      while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
      // 结构变了（数字段数、顺序不同）只能整格滚：没有可对齐的位。
      if (!usageStatRollSameShape(prevTokens, nextTokens)) {
        wrap.appendChild(usageStatRollCell(prev, text));
        return;
      }
      for (var i = 0; i < nextTokens.length; i++) {
        var before = prevTokens[i].value;
        var after = nextTokens[i].value;
        if (!nextTokens[i].number) {
          // 单位 / 符号：值没变就照抄；变了（K → M）整段滚一次。
          if (before === after) wrap.appendChild(document.createTextNode(after));
          else wrap.appendChild(usageStatRollCell(before, after));
          continue;
        }
        if (before === after) wrap.appendChild(document.createTextNode(after));
        else usageStatRollNumber(wrap, before, after);
      }
    }
    // raw 是这一格的真实数值，formatter 把数值格式化成显示文本。
    // 首次出现（没有上一帧读数）或动效关闭时直接落最终值、不滚：
    // 否则长会话一滚动每张卡都从头滚一遍，反而眼花。
    function usageAnimateStatNumber(node, raw, formatter) {
      if (!node) return;
      var value = Number(raw);
      if (!isFinite(value) || value < 0) {
        usageMessageSetText(node, formatter ? '' : raw);
        node._wbsStatText = undefined;
        return;
      }
      var finalText = formatter ? formatter(value) : String(Math.round(value));
      var prevText = node._wbsStatText;
      // 文字没变就不写 DOM：这一拍不滚、也不打断正在播的滚动。
      if (prevText === finalText) return;
      node._wbsStatText = finalText;
      if (!usageStatMotionEnabled() || prevText === undefined) {
        usageMessageSetText(node, finalText);
        return;
      }
      // 「—」不是数字：从空态变成数字时直接落值，不把破折号滚上去。
      if (prevText === '—' || prevText === '') {
        usageMessageSetText(node, finalText);
        return;
      }
      usageStatRollText(node, prevText, finalText);
    }
    // 数值格统一入口：known=false 直接置「—」并清掉上一帧读数，
    // 避免积分从「未知 → 0」时沿用旧的显示文本。
    function usagePatchStat(node, raw, formatter, known) {
      if (!node) return;
      if (known === false) {
        node._wbsStatText = undefined;
        usageMessageSetText(node, '—');
        return;
      }
      usageAnimateStatNumber(node, raw, formatter);
    }
    function patchUsageMessageCard(card, turn, state, metrics, last) {
      // 流式 → 完成只换一个类，不重建节点，卡片不会在回答写完的瞬间闪一下。
      card.classList.toggle('is-streaming', !!turn.streaming);
      var model = card.querySelector('[data-wbs-card-model]');
      if (model) {
        if (turn.modelName) {
          model.hidden = false;
          usageMessageSetText(model, turn.modelName);
        } else {
          model.hidden = true;
        }
      }
      var speed = usageTurnSpeedValue(turn);
      // 流式刚开始还不够算速度时不要借上一条回答的读数：宁可空着，
      // 也不把上一轮的速度当成本轮（那会让「本轮指标」在开头几秒说假话）。
      if (speed === null && last && metrics && !turn.streaming) speed = metrics.lastTps;
      var duration = usageMessageDuration(turn);
      // 数值走补间：Token / 积分 / 速度 / 耗时每秒变化时都有数字在跑的感觉。
      usagePatchStat(usageMessageStatValue(card, 'turn-token'), turn.tokens, formatUsageTokens, true);
      usagePatchStat(usageMessageStatValue(card, 'turn-credit'), turn.credit, usageCreditText, turn.creditKnown);
      usagePatchStat(usageMessageStatValue(card, 'turn-speed'), speed, formatUsageSpeed, speed !== null);
      usagePatchStat(usageMessageStatValue(card, 'turn-duration'), duration, formatUsageDuration, duration > 0);
      if (!last || !metrics) return;
      var average = metrics.weightedTps !== null ? metrics.weightedTps : metrics.averageTps;
      usagePatchStat(usageMessageStatValue(card, 'session-token'), metrics.cumulativeTokens, formatUsageTokens, true);
      usagePatchStat(usageMessageStatValue(card, 'session-credit'), metrics.cumulativeCredit, usageCreditText, metrics.cumulativeCreditKnown);
      usagePatchStat(usageMessageStatValue(card, 'session-speed'), average, formatUsageSpeed, average !== null && average !== undefined);
      usagePatchStat(usageMessageStatValue(card, 'session-duration'), metrics.cumulativeDurationMs, formatUsageDuration, metrics.cumulativeDurationMs > 0);
      // 会话轮数在「会话指标」标题行右端：跟着数字一起动，空值不占位。
      var rounds = card.querySelector('[data-wbs-session-rounds]');
      if (rounds) {
        var roundsText = usageSessionRoundsText(metrics.cumulativeRounds);
        if (rounds.textContent !== roundsText) rounds.textContent = roundsText;
        rounds.hidden = !roundsText;
      }
      var models = usageMessageModels(state);
      for (var i = 0; i < models.length; i++) {
        var row = card.querySelector('[data-wbs-model-row="' + i + '"]');
        if (!row) continue;
        var item = models[i];
        var info = usageModelRowInfo(item);
        usageMessageSetText(row.querySelector('[data-wbs-cell="name"] .wbs-message-usage-model-title'), info.modelName);
        usageMessageSetText(row.querySelector('[data-wbs-cell="rate"]'), usageModelRateText(info.meta, { rate: info.rate }));
        // 模型调用次数挂在模型名下方第二行：只换文本，不参与滚字，列宽不受影响。
        var callsText = usageModelCallsText(usageModelCallCount(item));
        var callsCell = row.querySelector('[data-wbs-cell="calls"]');
        if (!callsCell && callsText) {
          var metaRow = row.querySelector('.wbs-message-usage-model-meta');
          if (!metaRow) {
            metaRow = el('div', 'wbs-message-usage-model-meta');
            row.appendChild(metaRow);
          }
          callsCell = el('span', 'wbs-message-usage-model-calls');
          callsCell.setAttribute('data-wbs-cell', 'calls');
          metaRow.insertBefore(callsCell, metaRow.firstChild);
        }
        if (callsCell) {
          if (callsCell.textContent !== callsText) callsCell.textContent = callsText;
          callsCell.hidden = !callsText;
        }
        // 折扣倒计时与角标只换文本，不重建行，列宽不受影响。
        usageMessageSetText(row.querySelector('.wbs-message-usage-model-note'), info.note);
        // 模型表里的 Token / 积分也跟着补间，和上面两排数字的动效一致。
        usageAnimateStatNumber(row.querySelector('[data-wbs-cell="tokens"]'), Number(item.tokens) || 0, formatUsageTokens);
        usagePatchStat(row.querySelector('[data-wbs-cell="credit"]'), Number(item.credit) || 0, usageCreditText, !!item.creditKnown);
        var rateCell = row.querySelector('[data-wbs-cell="rate"]');
        if (rateCell) rateCell.classList.toggle('is-discount', !!(info.discount && info.discount.active));
      }
    }
    function removeUsageMessageCards() {
      var cards = document.querySelectorAll('.wbs-message-usage');
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].parentNode) cards[i].parentNode.removeChild(cards[i]);
      }
      // 卡片被清空后允许下一次（包括后台首次注入）重新挂载一轮。
      conversationUsage.cardsMounted = false;
    }
    // 滚动期间不往消息流里插节点：宿主虚拟列表正在换行，插入一条卡片会让
    // 可视区整体跳一下，就是用户说的「一滚就抽搐」。滚动停下后再补一次。
    var usageScrollBusyUntil = 0;
    function scheduleUsageCardSync() {
      if (conversationUsage.cardSyncTimer) return;
      conversationUsage.cardSyncTimer = setTimeout(function () {
        conversationUsage.cardSyncTimer = null;
        syncMessageUsageCards(conversationUsage.state);
      }, 240);
    }
    function ensureUsageScrollGate() {
      if (conversationUsage.scrollGateBound) return;
      conversationUsage.scrollGateBound = true;
      listen(document, 'scroll', function (event) {
        var target = event.target;
        if (target && target.nodeType === 1 && target.closest &&
          target.closest('.wbs-session-usage-popover,.wbs-usage-slider-config,.wbs-usage-model-menu')) return;
        usageScrollBusyUntil = Date.now() + 220;
        scheduleUsageCardSync();
      }, true);
    }
    function syncMessageUsageCards(state) {
      // 主题设置里关掉「会话指标」后不再渲染，已有卡片也一并移除。
      if (!messageUsageEnabled) {
        removeUsageMessageCards();
        return;
      }
      // 页面不可见时虚拟列表不可见，补卡只会白烧 CPU；重新可见时
      // syncConversationUsage 会立即补一轮（见 visibilitychange 监听）。
      // 首次挂载例外：允许在后台完成一次补卡，之后才按隐藏状态停掉。
      if (document.visibilityState === 'hidden' && conversationUsage.cardsMounted) {
        if (conversationUsage.perf) conversationUsage.perf.cardSkippedHidden++;
        return;
      }
      if (conversationUsage.perf) conversationUsage.perf.cardSyncs++;
      ensureUsageScrollGate();
      if (Date.now() < usageScrollBusyUntil) {
        scheduleUsageCardSync();
        return;
      }
      // 消息节点：优先带 id 的；当前会话新生成的消息可能还没有 data-message-id，
      // 这时退回全部回答节点，再按位置对齐（最新对最新），否则本会话一张卡都不出。
      // CodeBuddy CN 的回答节点是 .cb-assistant-message[data-discussion-message-id]。
      var agents = Array.prototype.slice.call(document.querySelectorAll(
        '.cr-agent[data-message-id],.cb-assistant-message[data-discussion-message-id]'
      ));
      if (!agents.length) {
        agents = Array.prototype.slice.call(document.querySelectorAll('.cr-agent,.cb-assistant-message'));
      }
      // 流式中的那一轮同样要出卡，所以「至少有一轮」的判据要算上 liveTurn。
      if (!state || ((!state.turns || !state.turns.length) && !state.liveTurn)) {
        removeUsageMessageCards();
        return;
      }
      var turns = (state.turns || []).filter(function (turn) { return !!turn; });
      // 卡片必须吃「当前 state」这一份读数：metrics 是在 renderConversationUsage 里
      // 按当时那份 state 算的，心跳只补卡片不重画浮层时，会话合计会落后一拍，
      // 表现为「一轮结束后会话指标还是上一轮的数字」。state 换了就地重算一次，
      // 官方读数复用同一份缓存，不多走 fiber。
      var metrics = conversationUsage.metrics;
      if (!metrics || conversationUsage.metricsState !== state) {
        metrics = buildUsageMetrics(state, usageOfficialContextCached());
        conversationUsage.metrics = metrics;
        conversationUsage.metricsState = state;
      }
      var lastTurn = latestUsageTurn(state);
      var accent = usageCardAccent();
      var liveTurn = state.liveTurn || null;
      // 等待回答的间隙（calls=0 且没有消息 id）只有 0 用量，没有值得展示的读数，
      // 却会按位置抢占最后一条已完成回答的节点，把那张卡换成 '__live__'。CodeDaddy
      // 的 webview 在等待期反复增删回答占位节点，被抢占的卡因此反复 replaceChild，
      // 挂在它上面的会话指标就「不断消失又出现」。等待期不挂卡，会话指标稳定留在
      // 最后一张完成卡；真正开始 streaming（calls=1）再按 id / 位置挂卡。
      if (liveTurn && !liveTurn.calls && !liveTurn.lastAssistantId) liveTurn = null;
      var liveTurnBase = liveTurn && liveTurn.lastAssistantId ? String(liveTurn.lastAssistantId).split('::')[0] : '';
      var liveTurnIndexKey = liveTurn && liveTurn.index !== undefined && liveTurn.index !== null &&
        Number.isFinite(Number(liveTurn.index)) ? String(liveTurn.index) : '';
      // 压缩前的终态快照和压缩后的流式续写属于同一轮：只由 liveTurn 出卡（挂在最终续写节点），
      // 旧节点不再保留一张「本轮指标」，否则压缩分隔符上方会多出一张像是独立轮次的卡。
      if (liveTurn) {
        turns = turns.filter(function (turn) {
          if (!turn) return false;
          if (liveTurnIndexKey && String(turn.index) === liveTurnIndexKey) return false;
          if (liveTurnBase && turn.lastAssistantId &&
              String(turn.lastAssistantId).split('::')[0] === liveTurnBase) return false;
          return true;
        });
      }
      var byId = Object.create(null);
      for (var ai = 0; ai < agents.length; ai++) {
        var agentId = agents[ai].getAttribute('data-message-id') ||
          agents[ai].getAttribute('data-discussion-message-id');
        if (agentId && !byId[agentId]) byId[agentId] = agents[ai];
      }
      // 同一个请求在上下文压缩后会投影出 base 与多段 ::ccmp_ 续写节点：
      // 卡片只认这条链上的最后一条回答节点，链上的 base 与中间续写不重复挂卡。
      var agentIdOf = function (node) {
        if (!node || typeof node.getAttribute !== 'function') return '';
        return node.getAttribute('data-message-id') ||
          node.getAttribute('data-discussion-message-id') || '';
      };
      var baseIdOf = function (id) {
        return String(id || '').split('::')[0] || '';
      };
      var byBase = Object.create(null);
      var agentBases = [];
      for (var bi = 0; bi < agents.length; bi++) {
        var agentBase = baseIdOf(agentIdOf(agents[bi]));
        agentBases.push(agentBase);
        if (!agentBase) continue;
        if (!byBase[agentBase]) byBase[agentBase] = [];
        byBase[agentBase].push(agents[bi]);
      }
      var agentForMessage = function (id) {
        if (!id) return null;
        var group = byBase[baseIdOf(id)];
        if (group && group.length) return group[group.length - 1];
        return byId[id] || null;
      };
      var reservedBases = Object.create(null);
      var reserveBase = function (id) {
        var base = baseIdOf(id);
        if (base) reservedBases[base] = true;
      };
      if (liveTurn) reserveBase(liveTurn.lastAssistantId);
      // 先按 id 一一配对；一条都对不上（整段消息都没有 id）时按顺序从末尾对齐。
      var assignments = [];
      var assignedAgents = [];
      for (var ti = 0; ti < turns.length; ti++) {
        var matchAgent = agentForMessage(turns[ti].lastAssistantId);
        if (!matchAgent || assignedAgents.indexOf(matchAgent) >= 0) continue;
        assignments.push({ agent: matchAgent, turn: turns[ti] });
        assignedAgents.push(matchAgent);
        reserveBase(turns[ti].lastAssistantId);
        reserveBase(agentIdOf(matchAgent));
      }
      if (!assignments.length && turns.length && agents.length) {
        var pairCount = Math.min(turns.length, agents.length);
        for (var pi = 0; pi < pairCount; pi++) {
          assignments.push({
            agent: agents[agents.length - 1 - pi],
            turn: turns[turns.length - 1 - pi],
          });
          assignedAgents.push(agents[agents.length - 1 - pi]);
        }
      }
      // 流式期间宿主会重建回答节点，消息 id 暂时对不上时 id 匹配只命中一部分。
      // 之前这些轮次直接被丢掉，宿主卡被当孤儿移除，固定展开的会话指标就跟着
      // 在两张卡之间来回闪；把剩余轮次按先后顺序配给尚未占用的节点，
      // 让卡片身份每一拍都稳定，会话指标不再搬家。
      // 已经在 DOM 里有归属（命中同一 base 链，或属于进行中的 liveTurn）的节点
      // 不参与补配，避免把旧轮次的卡挂到别的轮次压缩前的旧节点上。
      if (assignments.length && assignments.length < turns.length) {
        var freeTurns = [];
        for (var ft = 0; ft < turns.length; ft++) {
          var matched = false;
          for (var fm = 0; fm < assignments.length; fm++) {
            if (assignments[fm].turn === turns[ft]) { matched = true; break; }
          }
          if (!matched) freeTurns.push(turns[ft]);
        }
        var freeAgents = agents.filter(function (node, index) {
          if (assignedAgents.indexOf(node) >= 0) return false;
          var base = agentBases[index] || baseIdOf(agentIdOf(node));
          return !base || !reservedBases[base];
        });
        var pairLen = Math.min(freeTurns.length, freeAgents.length);
        for (var pk = 0; pk < pairLen; pk++) {
          var pairedAgent = freeAgents[freeAgents.length - 1 - pk];
          assignments.push({ agent: pairedAgent, turn: freeTurns[freeTurns.length - 1 - pk] });
          assignedAgents.push(pairedAgent);
        }
      }
      // 流式轮次：有的宿主在生成期间还不给消息 id，这时挂到最后一条回答上；
      // 它永远抢到「会话指标」那一块，回答写完后卡片原地变成完成态。
      if (liveTurn) {
        var liveAgent = null;
        if (liveTurn.lastAssistantId) {
          var liveGroup = byBase[baseIdOf(liveTurn.lastAssistantId)];
          liveAgent = liveGroup && liveGroup.length ? liveGroup[liveGroup.length - 1] : (byId[liveTurn.lastAssistantId] || null);
        }
        if (!liveAgent) {
          var freeAgents = agents.filter(function (node) { return assignedAgents.indexOf(node) < 0; });
          liveAgent = freeAgents.length ? freeAgents[freeAgents.length - 1] : (agents.length ? agents[agents.length - 1] : null);
        }
        if (liveAgent) {
          assignments = assignments.filter(function (entry) { return entry.agent !== liveAgent; });
          assignments.push({ agent: liveAgent, turn: liveTurn });
        }
      }
      var lastAgent = null;
      if (liveTurn) {
        lastAgent = assignments.length && assignments[assignments.length - 1].turn === liveTurn
          ? assignments[assignments.length - 1].agent : null;
        if (!lastAgent) {
          for (var la = 0; la < assignments.length; la++) {
            if (assignments[la].turn === liveTurn) { lastAgent = assignments[la].agent; break; }
          }
        }
      } else if (lastTurn) {
        for (var lb = 0; lb < assignments.length; lb++) {
          if (assignments[lb].turn === lastTurn) { lastAgent = assignments[lb].agent; break; }
        }
        if (!lastAgent && assignments.length) lastAgent = assignments[assignments.length - 1].agent;
      }
      // 会话指标主机带粘性：询问卡等待回答时，进行中的那一轮会短暂退化成上一条
      // 完成轮次，候选身份随之后退。若跟着搬，固定展开的会话指标会在两张卡之间
      // 来回闪；只有出现更新的轮次（index 更大）或原卡片消失时才换主机。
      var resolvedHost = usageResolveSessionHost(assignments, lastAgent, conversationUsage.sessionHost);
      lastAgent = resolvedHost ? resolvedHost.agent : null;
      conversationUsage.sessionHost = resolvedHost && resolvedHost.turn
        ? { id: usageMessageCardId(resolvedHost.turn), turnIndex: Number(resolvedHost.turn.index) || 0 }
        : null;
      // 模型明细只服务最后一张卡：每拍算一次，历史卡直接复用空签名，
      // 不再为每条回答重复序列化图标 / 探测折扣窗口。
      var modelSig = lastAgent ? usageMessageModelSig(state) : '';
      // 卡片按「挂在哪条回答上」去重：每个 agent 只留一张，别人的孤儿卡清掉。
      var agentForTurn = [];
      for (var ia = 0; ia < assignments.length; ia++) agentForTurn.push(assignments[ia].agent);
      var orphanCards = document.querySelectorAll('.wbs-message-usage');
      for (var c = 0; c < orphanCards.length; c++) {
        var owner = orphanCards[c].parentNode;
        while (owner && owner.nodeType === 1 && agentForTurn.indexOf(owner) < 0 &&
          !owner.classList.contains('cr-agent') && !owner.classList.contains('cb-assistant-message')) {
          owner = owner.parentNode;
        }
        if (agentForTurn.indexOf(owner) < 0) {
          if (orphanCards[c].parentNode) orphanCards[c].parentNode.removeChild(orphanCards[c]);
        }
      }
      for (var a = 0; a < agents.length; a++) {
        var agent = agents[a];
        var turn = null;
        for (var aj = 0; aj < assignments.length; aj++) {
          if (assignments[aj].agent === agent) { turn = assignments[aj].turn; break; }
        }
        var existing = agent.querySelectorAll('.wbs-message-usage');
        for (var x = 1; x < existing.length; x++) {
          if (existing[x].parentNode) existing[x].parentNode.removeChild(existing[x]);
        }
        var card = existing[0] || null;
        if (!turn) {
          if (card && card.parentNode) card.parentNode.removeChild(card);
          continue;
        }
        // 会话指标块只挂最新一轮：有流式轮次时是它，否则是最后一条完成的轮次。
        // 两处同时成立过就会出现两张卡都带会话指标，所以这里取其一。
        var last = agent === lastAgent;
        var body = agent.querySelector('.cr-agent__body') ||
          agent.querySelector('[class*="assistantMessageContent"]') ||
          agent;
        var footer = body.querySelector('.conversation-finished-footer') ||
          body.querySelector('[class*="chatMessageBottomToolbarWrapper"]') ||
          body.querySelector('[class*="BottomToolbarWrapper"]');
        var structure = usageMessageCardStructure(turn, last, modelSig);
        if (!card || card.getAttribute('data-wbs-card-sig') !== structure) {
          if (conversationUsage.perf) conversationUsage.perf.cardRebuilds++;
          var next = buildUsageMessageCard(turn, state, metrics, last, accent);
          next.setAttribute('data-wbs-card-sig', structure);
          if (card && card.parentNode) card.parentNode.replaceChild(next, card);
          card = next;
        } else {
          // 数字变了只改文本，不换节点：卡片高度稳定，滚动时不会抽搐。
          // 会话指标 / 图钉的显隐先补，再按 last 补一轮数值，避免新挂的块空一拍。
          syncUsageMessageCardExtras(card, state, metrics, last, modelSig);
          patchUsageMessageCard(card, turn, state, metrics, last);
        }
        // 卡片复用或重建后统一对齐图钉的持久化状态。
        if (last) syncUsageMessagePin(card);
        // footer 外面还包了一层操作栏容器；卡片插到这一整块之前，正文之后、操作栏之上。
        var footerBlock = footer;
        while (footerBlock && footerBlock.parentNode && footerBlock.parentNode !== body) footerBlock = footerBlock.parentNode;
        if (footerBlock && footerBlock.parentNode === body) {
          if (card.parentNode !== body || card.nextSibling !== footerBlock) body.insertBefore(card, footerBlock);
        } else if (card.parentNode !== body) {
          body.appendChild(card);
        }
      }
      conversationUsage.cardsMounted = true;
      armUsageDiscountRefresh(state);
    }
    // 折扣时段是整点边界：到点重画一次，挂着的卡片才会从「5 折」翻回「原价」。
    // 用一次性闹钟而不是常驻轮询——空闲时多一个 60 秒定时器纯属白烧 CPU。
    function armUsageDiscountRefresh(state) {
      if (!alive) return;
      var models = usageMessageModels(state);
      var next = 0;
      for (var i = 0; i < models.length; i++) {
        var discount = usageDiscountState(models[i].modelId, models[i].modelName, Date.now());
        if (!discount || !discount.until) continue;
        if (!next || discount.until < next) next = discount.until;
      }
      if (!next) return;
      if (conversationUsage.discountTimer && conversationUsage.discountAt === next) return;
      if (conversationUsage.discountTimer) clearTimeout(conversationUsage.discountTimer);
      conversationUsage.discountAt = next;
      conversationUsage.discountTimer = setTimeout(function () {
        conversationUsage.discountTimer = null;
        conversationUsage.discountAt = 0;
        if (!alive) return;
        syncMessageUsageCards(conversationUsage.state);
        if (conversationUsage.popover && !conversationUsage.popover.hidden) {
          renderUsageOverlaySections(conversationUsage.state);
        }
      }, Math.max(1500, next - Date.now() + 1500));
    }
    // 星尘与粒子是纯装饰层：低负载下延迟到关闭低负载后再建，
    // 避免在低负载用户的浮层里常驻 40 个不参与显示的子节点。
    // 星尘：22 条独立 3px 横带，圆点贴行尾，整行向后（左）掠过；每条各自错位，
    // 与原型 daddy-window-themes/deepseek.html 的 buildStars 完全对齐。
    function buildUsageStars(stars) {
      for (var i = 0; i < USAGE_SLIDER_STAR_COUNT; i++) {
        var row = el('i', 'wbs-session-usage-slider-star');
        row.style.top = USAGE_SLIDER_STARS[i].y + '%';
        var dot = el('i', 'wbs-session-usage-slider-star-dot');
        dot.style.setProperty('--wbs-star-a', String(USAGE_SLIDER_STARS[i].brightness));
        row.appendChild(dot);
        stars.appendChild(row);
      }
    }
    // 满档粒子层：只在最高档显现。粒子本身静态撒点，整层做一次呼吸上浮，
    // 动画元素是 1 个而不是 18 个。
    function buildUsageSparks(sparks) {
      sparks.setAttribute('aria-hidden', 'true');
      for (var s = 0; s < USAGE_SLIDER_SPARKS.length; s++) {
        var sparkSpec = USAGE_SLIDER_SPARKS[s];
        var spark = el('i', 'wbs-session-usage-slider-spark');
        spark.style.left = sparkSpec[0] + '%';
        spark.style.top = sparkSpec[1] + '%';
        spark.style.width = sparkSpec[2] + 'px';
        spark.style.height = sparkSpec[2] + 'px';
        // 明暗按粒子相位错开，静止时也有疏密；不再各自 setup 延迟与周期。
        spark.style.setProperty('--wbs-spark-b', String(Math.round((0.45 + sparkSpec[3] * 0.5) * 100) / 100));
        sparks.appendChild(spark);
      }
    }
    // 关闭低负载后按需补建；只有空的装饰容器才会重建，常态下零开销。
    function ensureUsageSliderDecor(host) {
      if (!host || wbsLiteModeActive()) return;
      var stars = host.querySelector('.wbs-session-usage-slider-stars');
      if (stars && !stars.children.length) buildUsageStars(stars);
      var sparks = host.querySelector('.wbs-session-usage-slider-sparks');
      if (sparks && !sparks.children.length) buildUsageSparks(sparks);
    }
    // 单条滑条骨架：标题与档位文字常驻，轨道上是填充 / 能量层 / 星尘 / 刻度 / 手柄。
    function buildUsageSlider(sectionClass, dataAttr, title, ariaLabel) {
      var slider = el('div', 'wbs-session-usage-slider ' + sectionClass);
      slider.setAttribute(dataAttr, '');
      var head = el('div', 'wbs-session-usage-slider-head');
      head.appendChild(el('span', 'wbs-session-usage-slider-title', title));
      var value = el('span', 'wbs-session-usage-slider-value', '—');
      head.appendChild(value);
      // 视觉读数是两行竖带推入；纯文本保持给屏幕阅读器，与原型一致。
      var valueRoll = el('span', 'wbs-session-usage-slider-value-roll');
      valueRoll.setAttribute('aria-hidden', 'true');
      var valueStrip = el('span', 'wbs-session-usage-slider-value-strip');
      valueStrip.appendChild(el('i'));
      valueStrip.appendChild(el('i'));
      valueRoll.appendChild(valueStrip);
      head.appendChild(valueRoll);
      slider.appendChild(head);
      var track = el('div', 'wbs-session-usage-slider-track');
      track.appendChild(el('i', 'wbs-session-usage-slider-fill'));
      var energy = el('i', 'wbs-session-usage-slider-energy');
      track.appendChild(energy);
      var stars = el('span', 'wbs-session-usage-slider-stars');
      if (!wbsLiteModeActive()) buildUsageStars(stars);
      track.appendChild(stars);
      var sparks = el('span', 'wbs-session-usage-slider-sparks');
      if (!wbsLiteModeActive()) buildUsageSparks(sparks);
      track.appendChild(sparks);
      var ticks = el('span', 'wbs-session-usage-slider-ticks');
      ticks.hidden = true;
      track.appendChild(ticks);
      track.appendChild(el('i', 'wbs-session-usage-slider-knob'));
      var input = el('input', 'wbs-session-usage-slider-input');
      input.type = 'range';
      input.min = '0';
      input.max = '0';
      input.step = '1';
      input.value = '0';
      input.setAttribute('aria-label', ariaLabel);
      track.appendChild(input);
      slider.appendChild(track);
      return { root: slider, track: track, input: input, value: value };
    }
    // 滑条数值：两行竖带推入，纯文本始终同步；低负载与减弱动效直接换值。
    function setUsageSliderValue(plain, label) {
      if (!plain) return;
      if (plain.textContent !== label) plain.textContent = label;
      var head = plain.parentNode;
      var strip = head && head.querySelector ? head.querySelector('.wbs-session-usage-slider-value-strip') : null;
      if (!strip) return;
      var rows = strip.children;
      if (!rows[0] || !rows[1]) return;
      if (!rows[0].textContent) { rows[0].textContent = label; rows[1].textContent = label; return; }
      if (rows[1].textContent === label) return;
      var reduced = false;
      try { reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) {}
      if (reduced || wbsLiteModeActive()) {
        rows[0].textContent = label;
        rows[1].textContent = label;
        strip.classList.remove('is-roll');
        plain.__rolling = false;
        return;
      }
      if (plain.__rolling) rows[0].textContent = rows[1].textContent;
      rows[1].textContent = label;
      strip.classList.remove('is-roll');
      void strip.offsetWidth;
      strip.classList.add('is-roll');
      plain.__rolling = true;
      clearTimeout(plain.__rollTimer);
      plain.__rollTimer = setTimeout(function () {
        rows[0].textContent = rows[1].textContent;
        plain.__rolling = false;
      }, 380);
    }
