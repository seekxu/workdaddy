    // ===== 模型倍率 / 夜间折扣 / 官方图标 =====
    // 倍率只认官方：宿主模型目录（provider options 里的倍率字段）优先，其次读
    // 官方模型选择面板上直接印着的「×0.11」。都读不到才退回参考表，并明确标注
    // 「参考」——倍率随活动变，写死一张表等于自己造一份假数据。
    var WBS_MODEL_RATE_KEYS = ['credits', 'credit', 'creditMultiplier', 'creditRatio', 'creditRate',
      'multiplier', 'ratio', 'rate', 'priceRatio', 'costRatio', 'points', 'creditCost', 'creditPerCall'];
    var WBS_MODEL_RATE_CONTAINERS = ['pricing', 'price', 'cost', 'credit', 'credits', 'billing',
      'meta', 'extra', 'attributes', 'config'];
    // 官方公开倍率（2026-12 整理）。只在读不到官方字段时兜底，界面标「参考」。
    var WBS_MODEL_RATE_REFERENCE = [
      { test: /hy\s*4|hy4|hy-4/i, rate: 0 },
      { test: /deepseek.*flash/i, rate: 0.06 },
      { test: /deepseek.*pro/i, rate: 0.16 },
      { test: /minimax.*m3/i, rate: 0.25 },
      { test: /kimi.*k2\.6/i, rate: 0.52 },
      { test: /glm.*5\.[12]/i, rate: 0.79 },
      { test: /kimi.*k3/i, rate: 1.62 },
    ];
    // 夜间折扣窗口按官方公开规则：DeepSeek 两个版本「工作日 09–12、14–18 原价，
    // 其余全部 5 折」；GLM-5.2 每天 23:00–08:00。比例未知时不编数字，只报「折扣中」。
    var WBS_DISCOUNT_RULES = [
      {
        key: 'deepseek-offpeak',
        test: /deepseek/i,
        ratio: 0.5,
        infoZh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
        infoEn: 'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times',
        window: function (date) {
          var day = date.getDay();
          var hour = date.getHours() + date.getMinutes() / 60;
          var weekday = day >= 1 && day <= 5;
          var peak = weekday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
          return { active: !peak, ratio: 0.5 };
        },
      },
      {
        key: 'glm-night',
        test: /glm.?5\.2|glm5\.2|glm-5v/i,
        ratio: null,
        infoZh: '每天 23:00–08:00 属夜间折扣',
        infoEn: 'Night discount every day 23:00–08:00',
        window: function (date) {
          var hour = date.getHours();
          return { active: hour >= 23 || hour < 8, ratio: null };
        },
      },
    ];
    function usageFiniteRate(value) {
      // 只接受真数字或纯数字字符串：usageNumber 会把 'abc' 也算成 0，
      // 那会让一个根本读不到倍率的模型被显示成「免费」。
      var num;
      if (typeof value === 'number') num = value;
      // 宿主的模型目录把倍率写成 "x0.35" / "×0.35"，数字前面带一个倍数符号；
      // 只认纯数字的话，整个目录的倍率都会被当成「读不到」。
      else if (typeof value === 'string' && /^\s*[x×*]\s*\d+(\.\d+)?\s*$/i.test(value)) {
        num = Number(value.replace(/[x×*\s]/gi, ''));
      } else if (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)) num = Number(value);
      else return null;
      if (!isFinite(num) || num < 0) return null;
      // 倍率是「相对 1.0 的倍数」，超过 100 的一定是 token 数或积分余额。
      if (num > 100) return null;
      return num;
    }
    // 深度受限地在对象里找倍率字段：模型目录的字段名各版本不一致，
    // 但都落在 credits / multiplier / ratio 这几个词根上。
    function usageRateFromObject(value, depth) {
      if (!value || typeof value !== 'object' || depth > 2) return null;
      var keys;
      try { keys = Object.keys(value); } catch (_) { return null; }
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var lower = key.toLowerCase();
        if (WBS_MODEL_RATE_KEYS.indexOf(key) >= 0 || WBS_MODEL_RATE_KEYS.indexOf(lower) >= 0) {
          var direct = usageFiniteRate(value[key]);
          if (direct !== null) return direct;
          if (value[key] && typeof value[key] === 'object') {
            var nested = usageFiniteRate(value[key].rate || value[key].ratio || value[key].multiplier || value[key].credits);
            if (nested !== null) return nested;
          }
        }
        if (WBS_MODEL_RATE_CONTAINERS.indexOf(lower) >= 0 && value[key] && typeof value[key] === 'object') {
          var inner = usageRateFromObject(value[key], depth + 1);
          if (inner !== null) return inner;
        }
      }
      return null;
    }
    // 官方模型面板（下拉）里每一项都印着倍率：直接读它，比猜字段更准，
    // 也让「官方调价后自动跟上」这件事不依赖我们改代码。
    function usageOfficialModelNodes() {
      var seeds = ['[role="listbox"]', '[role="menu"]', '[data-radix-popper-content-wrapper]',
        '[class*="model-select" i]', '[class*="modelSelect" i]', '[class*="model-list" i]'];
      var nodes = [];
      for (var i = 0; i < seeds.length; i++) {
        var found = document.querySelectorAll(seeds[i]);
        for (var j = 0; j < found.length && j < 6; j++) nodes.push(found[j]);
      }
      return nodes;
    }
    function usageNormalizeModelName(text) {
      return String(text || '').replace(/\s+/g, '').toLowerCase();
    }
    function usageModelNodeText(node) {
      if (!node) return '';
      var text = String(node.textContent || '');
      return text.replace(/\s+/g, ' ').trim();
    }
    // 从官方面板抓「倍率 + 折扣标签」两件事，结果按模型 id 缓存在内存里。
    // 抓不到就返回 null，由调用方退回参考表，绝不影响正常渲染。
    // 命中的节点可能有多个（外层容器也包含模型名），取文本最短的那个才是这一行本身；
    // 否则会把整个下拉里第一个 ×N 当成这个模型的倍率。
    function usageScanOfficialModelMeta(modelId, modelName) {
      if (!modelId && !modelName) return null;
      var want = usageNormalizeModelName(modelName || modelId);
      if (!want) return null;
      var nodes = usageOfficialModelNodes();
      var best = null;
      var bestLength = Infinity;
      for (var i = 0; i < nodes.length; i++) {
        var items = nodes[i].querySelectorAll('[role="option"],[role="menuitem"],li,button,div');
        for (var j = 0; j < items.length && j < 80; j++) {
          var item = items[j];
          var text = usageModelNodeText(item);
          // 一行模型项不会超过这个长度；再长就是整个下拉容器了。
          if (!text || text.length > 160) continue;
          var normalized = usageNormalizeModelName(text);
          if (normalized.indexOf(want) < 0) continue;
          if (text.length >= bestLength) continue;
          best = { item: item, text: text };
          bestLength = text.length;
        }
      }
      if (!best) return null;
      var text = best.text;
      var rateMatch = text.match(/(?:×|x)\s*(\d+(?:\.\d+)?)/i) || text.match(/(\d+(?:\.\d+)?)\s*(?:×|x)(?![a-z])/i);
      var meta = {
        rate: rateMatch ? Number(rateMatch[1]) : null,
        discount: /夜间折扣|限时免费|off.?peak|discount/i.test(text),
        discountLabel: (/夜间折扣/.test(text) ? '夜间折扣' : (/限时免费/.test(text) ? '限时免费' : '')),
      };
      // 这里不再顺手抓下拉里的图标节点：那一行里通常还有「选中对勾」（lucide-check），
      // 取第一个 svg 往往就取到它，于是模型图标变成一枚大对勾。
      // 图标统一走模型目录的 option.icon（见 usageIconFromOption），那儿拿到的才是品牌标。
      if (meta.rate === null && !meta.discount) return null;
      return meta;
    }
    function usageModelMeta(modelId, modelName) {
      var key = String(modelId || modelName || '');
      var cache = conversationUsage.modelMeta || (conversationUsage.modelMeta = Object.create(null));
      var cached = cache[key];
      if (cached && Date.now() - cached.at < 30000) return cached.value;
      var value = usageScanOfficialModelMeta(modelId, modelName) || null;
      // 模型目录（宿主 provider 的 options）里的 credits 是最直接的一份倍率，
      // 按 id 精确匹配、不依赖官方下拉有没有展开过，优先级高于从下拉文本里抓的读数。
      var option = usageOptionById(modelId);
      var catalogRate = option ? usageRateFromObject(option, 0) : null;
      if (catalogRate !== null) {
        value = Object.assign({ discount: false, discountLabel: '' }, value || {}, { rate: catalogRate });
      }
      cache[key] = { at: Date.now(), value: value };
      return value;
    }
    function usageReferenceRate(modelName) {
      var name = String(modelName || '');
      for (var i = 0; i < WBS_MODEL_RATE_REFERENCE.length; i++) {
        if (WBS_MODEL_RATE_REFERENCE[i].test.test(name)) return WBS_MODEL_RATE_REFERENCE[i].rate;
      }
      return null;
    }
    function usageDiscountRule(modelId, modelName) {
      var name = String(modelName || '') + ' ' + String(modelId || '');
      for (var i = 0; i < WBS_DISCOUNT_RULES.length; i++) {
        if (WBS_DISCOUNT_RULES[i].test.test(name)) return WBS_DISCOUNT_RULES[i];
      }
      return null;
    }
    // 折扣的起止时刻一律写钟点（今天 12:00 / 明天 08:00 / 周一 09:00）。
    // 以前写成「还有 23 小时 59 分」是拿倒计时当答案：窗口一长，倒计时既算不准
    // 也没法核对，而钟点随时能对着表看，还顺带说清「进入 / 结束」到底是哪一刻。
    function usageClockText(ms, now) {
      var at = new Date(ms);
      var base = new Date(usageNumber(now) || Date.now());
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var clock = pad(at.getHours()) + ':' + pad(at.getMinutes());
      var dayStart = new Date(base.getFullYear(), base.getMonth(), base.getDate()).getTime();
      var targetStart = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
      var days = Math.round((targetStart - dayStart) / 86400000);
      // 英文界面直接吐英文：这个片段会被塞进整句模板当占位内容，翻译器的
      // 「前置 key 吃掉后随空格」规则会把「今天 12:00」拼成「Today12:00」。
      var en = typeof WBS_LANGUAGE === 'string' && WBS_LANGUAGE === 'en';
      if (en) {
        if (days <= 0) return 'Today ' + clock;
        if (days === 1) return 'Tomorrow ' + clock;
        if (days === 2) return 'In 2 days ' + clock;
        return ['Sun ', 'Mon ', 'Tue ', 'Wed ', 'Thu ', 'Fri ', 'Sat '][at.getDay()] + clock;
      }
      if (days <= 0) return '今天 ' + clock;
      if (days === 1) return '明天 ' + clock;
      if (days === 2) return '后天 ' + clock;
      return '周' + '日一二三四五六'.charAt(at.getDay()) + ' ' + clock;
    }
    // 折扣窗口是「按天重复」的时段规则，下一处翻转点最多隔 8 天（周五夜到周一早
    // 就是 59 小时）。旧实现只往前探 25 小时，探不到就编一个「现在 + 24 小时」，
    // 于是整个周末的卡片都写着「还有 23 小时 59 分」且一分钟都不减。
    // 先按 5 分钟粒度粗探，命中区间后再逐分钟收敛到确切那一分钟。
    var WBS_DISCOUNT_PROBE_STEP_MIN = 5;
    var WBS_DISCOUNT_PROBE_LIMIT_MIN = 8 * 24 * 60;
    function usageDiscountFlip(rule, date) {
      // 从当前这一分钟的开头起算：窗口规则只认整分，带着秒去探会让返回的翻转点
      // 也不在整分上（08:59:50 探出 09:00:50），到点重画要晚最多 59 秒，
      // 界面上写着 09:00 实际 09:00:50 才翻面。
      var base = Math.floor(date.getTime() / 60000) * 60000;
      var current = rule.window(new Date(base)).active;
      var stepMin = WBS_DISCOUNT_PROBE_STEP_MIN;
      for (var step = stepMin; step <= WBS_DISCOUNT_PROBE_LIMIT_MIN; step += stepMin) {
        if (rule.window(new Date(base + step * 60000)).active === current) continue;
        for (var fine = step - stepMin + 1; fine <= step; fine++) {
          var at = new Date(base + fine * 60000);
          if (rule.window(at).active !== current) return at.getTime();
        }
        return base + step * 60000;
      }
      // 8 天都不翻转：这条规则看不住边界，宁可不给时刻，也不编一个假倒计时。
      return 0;
    }
    // 折扣态：active 表示此刻在折扣窗口里，until 是「下一次状态翻转」的时刻。
    // 进了折扣期按 ratio 折算倍率，退出就恢复原价——所以倍率必须跟着窗口算，
    // 不能缓存在页面里当常量。
    function usageDiscountState(modelId, modelName, now) {
      var rule = usageDiscountRule(modelId, modelName);
      if (!rule) return null;
      var at = usageNumber(now) || Date.now();
      // 按分钟缓存：同一分钟内折扣窗口与翻转时刻不会变，空闲轮询不必
      // 每次都把 8 天的边界重新探一遍。缓存键带分钟号，跨分钟自动
      // 失效；单测显式传入不同 now 时也各自落在不同键上，互不串值。
      var minute = Math.floor(at / 60000);
      var cacheKey = rule.key + '|' + String(modelId || '') + '|' + String(modelName || '') + '|' + minute;
      var cache = conversationUsage.discountCache || (conversationUsage.discountCache = Object.create(null));
      var cached = cache[cacheKey];
      if (cached) return cached;
      var date = new Date(at);
      var current = rule.window(date);
      // 规则本身是「时段」，解析式子写死在代码里反而更容易和官方口径错位，
      // 所以仍按 window() 探测，只是把探测范围放到 8 天、步长先粗后细。
      var until = usageDiscountFlip(rule, date);
      var value = {
        key: rule.key,
        active: current.active,
        ratio: current.ratio !== null && current.ratio !== undefined ? current.ratio : rule.ratio,
        until: until,
      };
      // 缓存上限：模型数量有限，但防止异常 id 把字典撑大。
      var keys = Object.keys(cache);
      if (keys.length > 120) {
        for (var ci = 0; ci < keys.length; ci++) {
          if (keys[ci] !== cacheKey) delete cache[keys[ci]];
        }
      }
      cache[cacheKey] = value;
      return value;
    }
    // 宿主模型目录里每个模型都带 icon：要么是 ModelIcon（props.url 指向官方 CDN
    // 或安装目录里的品牌图），要么是品牌图标组件（DeepSeekIcon / KimiIcon / HunyuanIcon…）。
    // React 元素本身就是 { type, props } 的普通对象，纯函数组件直接调用后就能序列化成
    // 静态 SVG —— 不必等官方下拉展开再去抓 DOM（那条路上抓到的是「选中对勾」）。
    // 只允许 SVG 的一小撮标签与属性，避免把宿主任意字符串原样 innerHTML 进页面。
    var USAGE_ICON_TAGS = { svg: 1, g: 1, path: 1, rect: 1, circle: 1, ellipse: 1, line: 1,
      polygon: 1, polyline: 1, defs: 1, clipPath: 1, mask: 1, title: 1, img: 1,
      linearGradient: 1, radialGradient: 1, stop: 1, use: 1, pattern: 1 };
    var USAGE_ICON_ATTRS = { d: 1, fill: 1, 'fill-rule': 1, 'fill-opacity': 1, 'clip-path': 1,
      'clip-rule': 1, transform: 1, viewBox: 1, width: 1, height: 1, xmlns: 1, r: 1, cx: 1,
      cy: 1, x: 1, y: 1, rx: 1, ry: 1, points: 1, stroke: 1, 'stroke-width': 1,
      'stroke-linecap': 1, 'stroke-linejoin': 1, opacity: 1, id: 1, src: 1, alt: 1,
      style: 1, offset: 1, 'stop-color': 1, 'stop-opacity': 1, x1: 1, x2: 1, y1: 1, y2: 1,
      gradientUnits: 1, gradientTransform: 1, patternUnits: 1, patternContentUnits: 1,
      patternTransform: 1, spreadMethod: 1, href: 1, 'xlink:href': 1 };
    // 图片资源（<img src>）允许 http/https/data:image 以及安装目录里的 file:
    // （Kimi 等品牌图标是 asar 内的 svg）。file: 只用于图片加载，绝不用于
    // href/xlink:href 或 style 里的 url()，避免把本机文件引到可执行引用上。
    var USAGE_ICON_URL = /^(?:https?:|file:|data:image\/)/i;
    var USAGE_ICON_REFERENCE = /^(?:https?:|data:image\/)/i;
    var USAGE_ICON_STYLE_PROPS = { fill: 1, stroke: 1, 'stroke-width': 1, 'stroke-linecap': 1,
      'stroke-linejoin': 1, 'fill-opacity': 1, 'stroke-opacity': 1, 'stop-color': 1,
      'stop-opacity': 1, opacity: 1, color: 1, 'font-size': 1, 'text-anchor': 1,
      'paint-order': 1, 'shape-rendering': 1 };
    function usageIconSafeReference(value) {
      var text = String(value || '').trim();
      if (!text) return false;
      if (text.charAt(0) === '#') return true; // 同文档 fragment（渐变/pattern 引用）
      if (USAGE_ICON_REFERENCE.test(text)) return true;
      // 相对路径没有协议，不会变成 javascript:/file:，允许。
      return !/^[a-z][a-z0-9+.-]*:/i.test(text);
    }
    function usageIconStyleText(prop, value) {
      if (!USAGE_ICON_STYLE_PROPS[prop]) return '';
      var text = String(value);
      // 只允许数字/颜色/函数式绘制值；出现 : ; { } < > 或 url(远程) 一律丢弃，
      // 防止通过 style 值再拼出新的属性或外部请求。
      if (!/^[#a-zA-Z0-9(),.%\s+-]*$/.test(text)) return '';
      if (/url\(\s*['"]?(?!#)/i.test(text)) return '';
      return text;
    }
    // 单色档位图标（currentColor 的 SVG）当图片加载会变黑，必须走 mask 才好跟随文字色。
    var USAGE_ICON_MASK_SRC = /\/model-icon\/wb-[A-Za-z0-9_-]+\.svg(?:[?#\s"']|$)/i;
    function usageIconAttrName(key) {
      if (key === 'className') return 'class';
      if (key === 'viewBox' || key === 'preserveAspectRatio') return key;
      // SVG 里这些属性是大小写敏感的 camelCase，不能按 CSS 规则转成短横线。
      if (key === 'gradientUnits' || key === 'gradientTransform' || key === 'patternUnits' ||
          key === 'patternContentUnits' || key === 'patternTransform' || key === 'spreadMethod' ||
          key === 'href' || key === 'xlink:href' || key === 'xmlns:xlink') return key;
      return String(key).replace(/[A-Z]/g, function (ch) { return '-' + ch.toLowerCase(); });
    }
    function usageIconMarkup(node, depth) {
      if (!node || depth > 8) return '';
      if (typeof node === 'string') return node;
      if (typeof node === 'number') return String(node);
      if (Array.isArray(node)) {
        var joined = '';
        for (var n = 0; n < node.length; n++) joined += usageIconMarkup(node[n], depth);
        return joined;
      }
      if (typeof node !== 'object') return '';
      var type = node.type;
      var props = node.props || {};
      if (type && typeof type === 'object') {
        // memo / forwardRef 外面包了一层，真正干活的是里面那个函数。
        if (typeof type.render === 'function') {
          try { return usageIconMarkup(type.render(props, null), depth + 1); } catch (_e) {
            return usageIconCompilerMarkup(type.render, props);
          }
        }
        if (type.type) return usageIconMarkup(Object.assign({}, node, { type: type.type }), depth + 1);
        return '';
      }
      if (typeof type === 'function') {
        var rendered;
        try {
          // class 组件不能当函数调用，new 出来再取 render()；函数组件带 hook 会抛错，
          // 抛错时安静返回空串，行里退回首字母牌，绝不影响菜单本身。
          rendered = type.prototype && type.prototype.isReactComponent
            ? new type(props).render() : type(props);
        } catch (_e) {
          // CodeBuddy CN 的图标组件用 React Compiler 生成，内部只有 useMemoCache。
          // 在普通定时器里直接调用会报 Invalid hook call；用假的编译器运行时
          // 重新求值组件源码，就能拿到同一份静态 SVG，不必等官方下拉展开。
          return usageIconCompilerMarkup(type, props);
        }
        var directMarkup = usageIconMarkup(rendered, depth + 1);
        // 部分组件直接调用不会抛错，但依赖宿主上下文（fragment / context 包装），
        // 序列化结果为空或不是图标。这时再走一次编译器静态求值兜底。
        if (!/^<(svg|img)\b/i.test(directMarkup)) {
          var compiledMarkup = usageIconCompilerMarkup(type, props);
          if (compiledMarkup) return compiledMarkup;
        }
        return directMarkup;
      }
      if (typeof type !== 'string' || !USAGE_ICON_TAGS[type]) return '';
      var attrs = '';
      var keys = Object.keys(props);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (key === 'children' || key === 'key' || key === 'ref') continue;
        var value = props[key];
        if (key === 'style' && value && typeof value === 'object') {
          var css = '';
          for (var cssKey in value) {
            if (!Object.prototype.hasOwnProperty.call(value, cssKey)) continue;
            if (value[cssKey] === null || value[cssKey] === undefined) continue;
            var cssProp = String(cssKey).replace(/[A-Z]/g, function (ch) { return '-' + ch.toLowerCase(); });
            var cssValue = usageIconStyleText(cssProp, value[cssKey]);
            if (!cssValue) continue;
            css += cssProp + ':' + cssValue + ';';
          }
          if (css) attrs += ' style="' + css.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"';
          continue;
        }
        var kind = typeof value;
        if (value === null || value === undefined || kind === 'object' || kind === 'function' || kind === 'boolean') continue;
        var name = usageIconAttrName(key);
        if (!USAGE_ICON_ATTRS[name]) continue;
        if (name === 'href' || name === 'xlink:href') {
          if (!usageIconSafeReference(value)) continue;
        } else if (name === 'src' && !USAGE_ICON_URL.test(String(value).trim())) {
          continue;
        }
        attrs += ' ' + name + '="' + String(value)
          .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"';
      }
      if (type === 'img') return '<img' + attrs + '>';
      return '<' + type + attrs + '>' + usageIconMarkup(props.children, depth + 1) + '</' + type + '>';
    }
    // React Compiler 组件（CodeBuddy CN）只有一个 useMemoCache 依赖。
    // 用假的 W.c / c.jsx 重新执行组件源码，产出纯静态 SVG；按源码缓存，
    // 菜单每次展开不重复求值。拿不到就安静返回空串。
    // 注意：这里不再保留「Blob + 动态 import」的兜底——那是为了绕过宿主的
    // Trusted Types 而设计的，等于注入层主动规避页面的 CSP。宿主启用
    // Trusted Types 时 new Function 会被拦下，此时直接降级首字母牌。
    var USAGE_COMPILED_ICON_CACHE = Object.create(null);
    function usageIconCompilerMarkup(type, props) {
      if (typeof type !== 'function') return '';
      var source = '';
      try { source = Function.prototype.toString.call(type); } catch (_e) { return ''; }
      if (!source || source.indexOf('react.memo_cache_sentinel') < 0) return '';
      if (Object.prototype.hasOwnProperty.call(USAGE_COMPILED_ICON_CACHE, source)) {
        var cached = USAGE_COMPILED_ICON_CACHE[source];
        // 空串不进缓存：首帧求值失败时如果缓存了空值，后续每次渲染都会
        // 命中空串，模型菜单就会永久停在首字母牌，直到整页刷新。
        if (cached) return cached;
      }
      if (source.indexOf('.c(') < 0) return '';
      var sentinel = Symbol.for('react.memo_cache_sentinel');
      var fakeRuntime = {
        c: function (size) {
          var cache = new Array(size);
          for (var i = 0; i < size; i++) cache[i] = sentinel;
          return cache;
        },
      };
      var fakeJsx = {
        jsx: function (tag, attrs) { return { type: tag, props: attrs || {} }; },
        jsxs: function (tag, attrs) { return { type: tag, props: attrs || {} }; },
        jsxDEV: function (tag, attrs) { return { type: tag, props: attrs || {} }; },
      };
      var markup = '';
      try {
        var factory = new Function('W', 'c', 'return (' + source + ')');
        var component = factory(fakeRuntime, fakeJsx);
        markup = usageIconMarkup(component(props || {}, null), 0);
      } catch (_e) {
        // 宿主启用 Trusted Types 时 new Function 会被 CSP 拦下，直接降级首字母牌；
        // 不再用 Blob + import 绕 CSP。
        markup = '';
      }
      if (Object.keys(USAGE_COMPILED_ICON_CACHE).length > 80) USAGE_COMPILED_ICON_CACHE = Object.create(null);
      if (markup) USAGE_COMPILED_ICON_CACHE[source] = markup;
      return markup;
    }
    // 返回 { type: 'img', src } 或 { type: 'svg', markup }；都拿不到才交给首字母牌。
    function usageIconFromOption(option) {
      if (!option) return null;
      var candidates = [option.icon, option.colorIcon];
      for (var c = 0; c < candidates.length; c++) {
        var icon = candidates[c];
        if (!icon || typeof icon !== 'object') continue;
        var url = icon.props && icon.props.url;
        if (typeof url === 'string' && USAGE_ICON_URL.test(url)) return { type: 'img', src: url };
        var markup = usageIconMarkup(icon, 0);
        if (!markup) continue;
        if (/^<img\b/i.test(markup)) {
          var src = markup.match(/\ssrc="([^"]+)"/i);
          if (src && USAGE_ICON_URL.test(src[1])) return { type: 'img', src: src[1] };
          continue;
        }
        if (/^<svg\b/i.test(markup)) return { type: 'svg', markup: markup };
      }
      return null;
    }
    // 图标组件的名字：memo / forwardRef 会套几层，一直拆到真正的那个函数。
    function usageIconComponentName(icon) {
      var type = icon && icon.type;
      var depth = 0;
      while (type && typeof type === 'object' && depth++ < 4) type = type.type || type.render;
      return typeof type === 'function' ? String(type.name || '') : '';
    }
    // 用户自建的第三方模型（custom-local:kimi-k3.1-pro）宿主只给一个通用方块图标；
    // 同名的标准模型就在同一个列表里，借它的品牌标过来，两行才不会一个鲸鱼一个方块。
    function usageSiblingOption(option) {
      var id = String(option && option.id || '');
      var at = id.indexOf(':');
      if (at < 0) return null;
      var tail = id.slice(at + 1);
      if (!tail) return null;
      var options = conversationUsage.rawModelOptions || [];
      for (var i = 0; i < options.length; i++) {
        var other = options[i];
        if (!other || other === option || String(other.id) !== tail) continue;
        // 对方也只是通用图标就没必要借，避免方块换方块。
        if (/^Default/.test(usageIconComponentName(other.icon))) continue;
        return other;
      }
      return null;
    }
    // 目录里按 id 找模型对象：明细行只带 id/name，图标与倍率还要回目录里取。
    function usageOptionById(modelId) {
      var text = String(modelId || '');
      if (!text) return null;
      var options = conversationUsage.rawModelOptions || [];
      for (var i = 0; i < options.length; i++) {
        if (options[i] && String(options[i].id) === text) return options[i];
      }
      return null;
    }
    // 图标跨文档缓存：CodeDaddy 的编辑器窗口里只有浮层面板，聊天的 React 树在
    // 另一份文档（Agents 窗口 / webview）里，读不到宿主模型目录，模型行只能
    // 退化成首字母牌。哪个文档能读到目录，就把序列化结果按模型 id 存一份，
    // 另一个窗口直接复用。两个窗口同源，localStorage 天然互通。
    var WBS_MODEL_ICON_CACHE_KEY = 'workdaddy.model-icons.v1.' + (typeof PROFILE_ID === 'string' ? PROFILE_ID : '');
    function usageIconCacheStore() {
      if (conversationUsage.iconCache) return conversationUsage.iconCache;
      var store = { icons: Object.create(null) };
      try {
        var raw = window.localStorage.getItem(WBS_MODEL_ICON_CACHE_KEY);
        var parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.v === 1 && parsed.icons && typeof parsed.icons === 'object') {
          for (var id in parsed.icons) {
            if (!Object.prototype.hasOwnProperty.call(parsed.icons, id)) continue;
            var entry = parsed.icons[id];
            if (!entry || typeof entry !== 'object') continue;
            if (entry.type === 'svg' && typeof entry.markup === 'string' && /^<svg\b/i.test(entry.markup)) store.icons[id] = entry;
            else if (entry.type === 'img' && typeof entry.src === 'string' && USAGE_ICON_URL.test(entry.src)) store.icons[id] = entry;
          }
        }
      } catch (_) { /* 隐私模式或配额异常时退化为只用内存 */ }
      conversationUsage.iconCache = store;
      return store;
    }
    function usageCachedIcon(modelId) {
      var id = String(modelId || '');
      if (!id) return null;
      var store = usageIconCacheStore();
      return store.icons[id] || null;
    }
    function usageRememberIcon(modelId, value) {
      var id = String(modelId || '');
      if (!id || !value) return;
      if (!(value.type === 'svg' && typeof value.markup === 'string') &&
          !(value.type === 'img' && typeof value.src === 'string')) return;
      var store = usageIconCacheStore();
      store.icons[id] = value;
      var ids = Object.keys(store.icons);
      // 目录会随版本变化，只保留最近写入的 120 条，避免 storage 无界增长。
      if (ids.length > 120) {
        for (var i = 0; i < ids.length - 120; i++) delete store.icons[ids[i]];
      }
      try {
        window.localStorage.setItem(WBS_MODEL_ICON_CACHE_KEY, JSON.stringify({ v: 1, icons: store.icons }));
      } catch (_) { /* 配额满时保留内存副本，不影响本次渲染 */ }
    }
    // 序列化一次就存住：菜单一次重绘要画 21 行，图标不该每次都重建。
    // provider 每次读出来都是新对象，所以按 id + 图标来源签名缓存，不比对元素身份。
    function usageOptionIcon(option) {
      if (!option || !option.icon) return null;
      var cache = conversationUsage.modelIcons || (conversationUsage.modelIcons = Object.create(null));
      var key = String(option.id || '');
      var props = option.icon.props || {};
      var type = option.icon.type;
      var signature = (typeof props.url === 'string' ? props.url : '') + '|' +
        (typeof type === 'function' ? (type.name || 'fn') : (type && type.type && type.type.name || 'obj'));
      var hit = cache[key];
      // 只缓存成功结果：宿主图标组件首帧偶尔求值失败，空值若被缓存
      // 会让整份菜单在 5 分钟内一直显示首字母牌。
      if (hit && hit.value && hit.signature === signature && Date.now() - hit.at < 5 * 60000) return hit.value;
      var value = usageIconFromOption(option);
      // 宿主对自建模型只给通用方块：能从同名标准模型借到品牌标就借。
      if (!value || /^Default/.test(usageIconComponentName(option.icon))) {
        var sibling = usageSiblingOption(option);
        var borrowed = sibling ? usageIconFromOption(sibling) : null;
        if (borrowed) value = borrowed;
      }
      if (value) cache[key] = { signature: signature, value: value, at: Date.now() };
      if (value) usageRememberIcon(key, value);
      return value;
    }
    // 模型行先读本页目录，本页没有目录（编辑器窗口只有浮层面板）再读跨文档缓存。
    function usageModelIconFor(option, modelId) {
      var value = option ? usageOptionIcon(option) : null;
      if (value) return value;
      return usageCachedIcon(modelId || (option && option.id));
    }
    // 宿主图标组件把颜色写成 color:var(--cb-color-text-primary) 这类主题变量。
    // 图标搬进面板后这些变量在别的窗口不一定存在，无效值会让 svg 退回黑色，
    // 深色主题下整排图标看不见。去掉这类声明，交给 currentColor 跟随行内文字色，
    // 深浅主题都自适应；width/height 等其余内联样式保持原样。
    function usageStripIconColorVars(markup) {
      return String(markup || '').replace(/(\sstyle=")([^"]*)(")/g, function (match, open, body, close) {
        var kept = [];
        var parts = body.split(';');
        for (var i = 0; i < parts.length; i++) {
          var text = parts[i].trim();
          if (!text) continue;
          if (/^color\s*:/i.test(text) && /var\(/i.test(text)) continue;
          kept.push(text);
        }
        return kept.length ? open + kept.join(';') + close : '';
      });
    }
    function usageModelIconHtml(icon, modelName, modelId) {
      if (icon && icon.type === 'img' && USAGE_ICON_URL.test(icon.src)) {
        var iconSrc = icon.src.replace(/"/g, '&quot;');
        // 宿主的「工作强度」档位图标（wb-fast / wb-balanced / wb-primary）是 currentColor
        // 单色 SVG。走 <img> 时 SVG 是独立文档，currentColor 解析成初始值黑色，深色主题下
        // 就成了一排黑图标。这类图标改走 CSS mask，颜色由 background-color:currentColor
        // 决定，跟随所在行的文字色，深浅主题都正确；彩色品牌图标仍原样走 img。
        if (USAGE_ICON_MASK_SRC.test(icon.src)) {
          return '<i class="wbs-message-usage-model-icon is-mask" aria-hidden="true" style="--wbs-icon-mask:url(&quot;' + iconSrc + '&quot;)"></i>';
        }
        return '<img class="wbs-message-usage-model-icon" src="' + iconSrc + '" alt="" loading="lazy">';
      }
      if (icon && icon.type === 'svg') {
        return '<i class="wbs-message-usage-model-icon is-svg">' + usageStripIconColorVars(icon.markup) + '</i>';
      }
      // 目录里实在没有图标（例如用户自建的第三方模型）才用首字母牌，颜色仍是主题色。
      var letter = String(modelName || modelId || '?').replace(/[^0-9A-Za-z\u4e00-\u9fa5]/g, '').charAt(0).toUpperCase() || '?';
      return '<i class="wbs-message-usage-model-icon is-letter">' + letter + '</i>';
    }
    function usageModelRateText(meta, rateInfo) {
      if (!rateInfo) return '';
      // 没有官方倍率、参考表也没命中时 rate 是 null（不是 0）。以前这里直接
      // rateInfo.rate.toFixed(...) 会抛 TypeError，把整张模型菜单的渲染带崩：
      // 菜单撑开了但没定位，停在小窗外面，看起来就是「点模型没反应」。
      var rate = rateInfo.rate;
      if (rate === null || rate === undefined || rate === '' || !isFinite(Number(rate))) return '';
      rate = Number(rate);
      // 免费模型倍率固定写 ×0.00，和旁边付费模型的 ×N 列对齐，不再用「免费」两字撑歪列宽。
      if (rate === 0) return '×0.00';
      return '×' + (rate % 1 === 0 ? rate.toFixed(0) : String(Number(rate.toFixed(3))));
    }
    // 一行需要的全部信息：官方图标、完整模型名、倍率（折扣期按折后价）、
    // 折扣倒计时（进入前 / 折扣中两种口径）。
    function usageModelRowInfo(item) {
      var modelId = String(item.modelId || '');
      var modelName = String(item.modelName || item.modelId || '未知模型');
      var meta = usageModelMeta(modelId, modelName);
      var rate = meta && meta.rate !== null && meta.rate !== undefined ? meta.rate : null;
      var rateSource = rate !== null ? 'official' : 'none';
      if (rate === null) {
        var reference = usageReferenceRate(modelName);
        if (reference !== null) { rate = reference; rateSource = 'reference'; }
      }
      var discount = usageDiscountState(modelId, modelName, Date.now());
      var shown = rate;
      if (rate !== null && discount && discount.active && discount.ratio) {
        shown = Math.round(rate * discount.ratio * 1000) / 1000;
      }
      // 免费模型（倍率 0）只挂「免费额度」角标：不叠「夜间折扣 / 限时免费」与倒计时，
      // 也不按折后价展示；其它要付积分的模型维持原来的折扣提示。
      var freeRate = rate !== null && Number(rate) === 0;
      // 官方模型目录的活动徽标 tags（badge:限时免费:#FF0000 / badge:夜间折扣:#1E90FF）
      // 与活动 hover 文案都作为标签来源：有夜间折扣或限时免费时必须显示对应标签。
      var promoLabel = String(meta && meta.discountLabel || '');
      var catalogRow = null;
      try { catalogRow = usageModelCatalogEntry(modelId, modelName); } catch (_) { catalogRow = null; }
      var badges = catalogRow && Array.isArray(catalogRow.badges) ? catalogRow.badges : [];
      for (var bi = 0; bi < badges.length; bi++) {
        var badgeLabel = String(badges[bi] && badges[bi].label || '');
        if (/限时免费/.test(badgeLabel)) { promoLabel = '限时免费'; break; }
        if (/夜间折扣/.test(badgeLabel) && promoLabel !== '限时免费') promoLabel = '夜间折扣';
      }
      var promos = catalogRow && Array.isArray(catalogRow.promotions) ? catalogRow.promotions : [];
      for (var pi = 0; pi < promos.length; pi++) {
        var promoText = String(promos[pi] && (promos[pi].zh || promos[pi].en) || '');
        if (/限时免费/.test(promoText)) { promoLabel = '限时免费'; break; }
        if (/夜间折扣/.test(promoText) && promoLabel !== '限时免费') promoLabel = '夜间折扣';
      }
      if (freeRate) discount = null;
      var note = '';
      var tag = '';
      if (promoLabel === '限时免费') tag = '限时免费';
      else if (promoLabel === '夜间折扣' || discount) tag = '夜间折扣';
      else if (freeRate) tag = '免费额度';
      // 免费额度耗尽或已转积分口径后，不再挂「限时免费 / 免费额度」这类免费标签；
      // 夜间折扣是付费折扣，不受影响。
      if ((tag === '限时免费' || tag === '免费额度') && !usageModelFreeQuotaActive(modelId, modelName)) tag = '';
      if (discount) {
        // 写死钟点而不是倒计时：结束/进入时刻可核对，也不用每秒重算。
        var pctText = discount.ratio ? (Math.round(discount.ratio * 100) + '%') : '';
        var clockText = discount.until ? usageClockText(discount.until, Date.now()) : '';
        if (discount.active) {
          if (!clockText) note = pctText ? ('已按 ' + pctText + ' 计价') : '折扣中';
          else note = (pctText ? ('已按 ' + pctText + ' 计价 ') : '折扣中 ') + clockText + ' 结束';
        } else if (clockText) {
          // 倒计时必须是句首字面量（「预计 …」），翻译器只从每个位置的首字符
          // 找 key：以 {time} 开头的模板永远匹配不到，英文界面就会剩半句中文。
          note = '预计 ' + clockText + ' 起' + (pctText ? (' ' + pctText + ' 折扣') : '折扣');
        } else {
          note = '当前原价';
        }
      }
      // 图标永远从模型目录取（item 里带了就直接用，明细行只有 id 就回目录查），
      // 目录里没有才退回首字母牌。
      var option = item.option || usageOptionById(modelId);
      return {
        modelId: modelId,
        modelName: modelName,
        meta: meta,
        rate: shown,
        rateSource: rateSource,
        originalRate: rate,
        discount: discount,
        tag: tag,
        note: note,
        icon: usageModelIconHtml(usageModelIconFor(option, modelId), modelName, modelId),
      };
    }
    function usageMessageModelCell(kind, text) {
      var cell = el('span', 'wbs-message-usage-model-cell wbs-message-usage-model-num');
      cell.setAttribute('data-wbs-cell', kind);
      cell.textContent = text;
      return cell;
    }
    // 会话轮数与单模型调用次数：都只放在消息卡展开后的「会话指标」区域。
    function usageSessionRoundsText(count) {
      var n = Math.round(Number(count) || 0);
      return n > 0 ? wbsTranslateString('共 {n} 轮', WBS_LANGUAGE).replace('{n}', String(n)) : '';
    }
    function usageModelCallsText(count) {
      var n = Math.round(Number(count) || 0);
      return n > 0 ? wbsTranslateString('调用 {n} 次', WBS_LANGUAGE).replace('{n}', String(n)) : '';
    }
    // 模型明细的「调用 N 次」：有逐次 API 真实次数时按真实次数显示（一轮里模型可能被
    // 调用几十上百次），拿不到请求级数据时才退回按对话请求计数。
    function usageModelCallCount(item) {
      if (!item) return 0;
      var apiCalls = Number(item.apiCalls);
      if (isFinite(apiCalls) && apiCalls > 0) return apiCalls;
      return Number(item.calls) || 0;
    }
    function usageMessageModelRow(item, index) {
      var info = usageModelRowInfo(item);
      var callsText = usageModelCallsText(usageModelCallCount(item));
      var row = el('div', 'wbs-message-usage-model-row');
      row.setAttribute('data-wbs-model-row', String(index));
      var iconCell = el('span', 'wbs-message-usage-model-cell wbs-message-usage-model-glyph');
      iconCell.innerHTML = info.icon;
      row.appendChild(iconCell);
      var nameCell = el('span', 'wbs-message-usage-model-cell wbs-message-usage-model-name');
      nameCell.setAttribute('data-wbs-cell', 'name');
      nameCell.appendChild(el('span', 'wbs-message-usage-model-title', info.modelName));
      row.appendChild(nameCell);
      var rateCell = usageMessageModelCell('rate', usageModelRateText(info.meta, { rate: info.rate }));
      if (info.rateSource === 'reference') rateCell.classList.add('is-reference');
      if (info.discount && info.discount.active) rateCell.classList.add('is-discount');
      row.appendChild(rateCell);
      row.appendChild(usageMessageModelCell('tokens', formatUsageTokens(item.tokens)));
      row.appendChild(usageMessageModelCell('credit', item.creditKnown ? formatUsageCredit(item.credit, true) : '—'));
      // 调用次数、折扣角标与倒计时挂在模型名下方第二行、横跨「名称 → 积分」。
      if (callsText || info.tag || info.note) {
        var meta = el('div', 'wbs-message-usage-model-meta');
        if (callsText) {
          var calls = el('span', 'wbs-message-usage-model-calls');
          calls.setAttribute('data-wbs-cell', 'calls');
          calls.textContent = callsText;
          meta.appendChild(calls);
        }
        if (info.tag) {
          var tag = el('span', 'wbs-message-usage-model-tag', info.tag);
          if (info.discount && info.discount.active) tag.classList.add('is-active');
          meta.appendChild(tag);
        }
        if (info.note) meta.appendChild(el('span', 'wbs-message-usage-model-note', info.note));
        row.appendChild(meta);
      }
      return row;
    }
    function usageMessageModelTable(models) {
      var table = el('div', 'wbs-message-usage-models');
      var head = el('div', 'wbs-message-usage-model-row wbs-message-usage-model-head');
      head.appendChild(el('span', 'wbs-message-usage-model-cell wbs-message-usage-model-glyph'));
      head.appendChild(el('span', 'wbs-message-usage-model-cell', '模型'));
      // 表头固定四列（模型 / 倍率 / Token / 积分），折扣角标与倒计时挂在模型名下方一行。
      ['倍率', 'Token', '积分'].forEach(function (label) {
        head.appendChild(el('span', 'wbs-message-usage-model-cell wbs-message-usage-model-num', label));
      });
      table.appendChild(head);
      models.forEach(function (item, index) {
        table.appendChild(usageMessageModelRow(item, index));
      });
      return table;
    }
    // 「会话指标」图钉：悬浮只做偷看，点图钉才把会话指标与模型表固定在卡片下方。
    function buildUsageMessageMore(pinned) {
      var more = el('button', 'wbs-message-usage-more');
      more.type = 'button';
      more.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      more.setAttribute('aria-label', pinned ? '取消固定' : '固定会话指标');
      more.title = pinned ? '取消固定' : '固定会话指标';
      more.innerHTML = usageIcon('pin');
      listen(more, 'click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        var card = more.closest ? more.closest('.wbs-message-usage') : more.parentNode && more.parentNode.parentNode;
        if (!card) return;
        var next = !card.classList.contains('is-open');
        card.classList.toggle('is-open', next);
        more.setAttribute('aria-pressed', next ? 'true' : 'false');
        more.setAttribute('aria-label', next ? '取消固定' : '固定会话指标');
        more.title = next ? '取消固定' : '固定会话指标';
        // 持久化：切到别的会话、重建消息卡后仍按这次选择展开或收起。
        setMessageUsagePinned(next);
      });
      return more;
    }
    // 复用中的卡片也要对齐持久化状态：宿主可能把上一条消息的节点
    // 挪给另一个会话（签名恰好没变），只靠建卡时加类会留下上一会话的展开态。
    function syncUsageMessagePin(card) {
      if (!card) return;
      if (card.classList.contains('is-open') !== messageUsagePinned) {
        card.classList.toggle('is-open', messageUsagePinned);
      }
      var more = card.querySelector('.wbs-message-usage-more');
      if (!more) return;
      var pressed = messageUsagePinned ? 'true' : 'false';
      if (more.getAttribute('aria-pressed') === pressed) return;
      more.setAttribute('aria-pressed', pressed);
      var label = messageUsagePinned ? '取消固定' : '固定会话指标';
      more.setAttribute('aria-label', label);
      more.title = label;
    }
    function buildUsageMessageCard(turn, state, metrics, last, accent) {
      var card = el('div', 'wbs-message-usage');
      card.setAttribute('data-wbs-message-usage', turn.lastAssistantId || '__live__');
      card.style.setProperty('--wbs-message-accent', accent || '#4d6bfe');
      card.classList.toggle('is-streaming', !!turn.streaming);
      var head = el('div', 'wbs-message-usage-head');
      var title = el('span', 'wbs-message-usage-title');
      title.appendChild(el('i', 'wbs-message-usage-dot'));
      title.appendChild(el('span', 'wbs-message-usage-title-text', '本轮指标'));
      head.appendChild(title);
      var model = el('span', 'wbs-message-usage-model');
      model.setAttribute('data-wbs-card-model', '1');
      if (turn.modelName) model.textContent = turn.modelName;
      else model.hidden = true;
      head.appendChild(model);
      // 整张卡只有一个开关（设置里的「会话指标」）：打开就三块全在，
      // 关掉连卡都不渲染，不存在「只留标题」的中间态。
      if (last) {
        head.appendChild(buildUsageMessageMore(messageUsagePinned));
        // 固定状态跨会话保留：重建卡片时直接按上次选择展开，不用再点一次。
        if (messageUsagePinned) card.classList.add('is-open');
      }
      card.appendChild(head);
      card.appendChild(usageMessageStatLine(turn, metrics, last, 'turn'));
      if (last) {
        card.appendChild(buildUsageMessageSession(state, metrics));
        card.setAttribute('data-wbs-card-model-sig', usageMessageModelSig(state));
      }
      return card;
    }
    // 会话指标与模型列表不进默认布局：默认只留本轮四个数字，
    // 展开（或悬浮）时把这块浮在卡片上方（absolute），高度不变，
    // 滚动与每秒刷新都不会把正文顶来顶去。
    function buildUsageMessageSession(state, metrics) {
      var pop = el('div', 'wbs-message-usage-pop');
      var session = el('div', 'wbs-message-usage-session');
      var sessionHead = el('div', 'wbs-message-usage-session-head');
      sessionHead.appendChild(el('span', 'wbs-message-usage-subhead', '会话指标'));
      var rounds = el('span', 'wbs-message-usage-rounds');
      rounds.setAttribute('data-wbs-session-rounds', '1');
      var roundsText = usageSessionRoundsText(metrics ? metrics.cumulativeRounds : 0);
      rounds.textContent = roundsText;
      rounds.hidden = !roundsText;
      sessionHead.appendChild(rounds);
      session.appendChild(sessionHead);
      var average = metrics && metrics.weightedTps !== null ? metrics.weightedTps : (metrics ? metrics.averageTps : null);
      var sessionLine = el('div', 'wbs-message-usage-line wbs-message-usage-line-session');
      sessionLine.appendChild(usageMessageStat('Token', metrics ? formatUsageTokens(metrics.cumulativeTokens) : '—', 'session-token'));
      sessionLine.appendChild(usageMessageStat('积分', metrics && metrics.cumulativeCreditKnown ? usageCreditText(metrics.cumulativeCredit) : '—', 'session-credit'));
      sessionLine.appendChild(usageMessageStat('速度', average !== null && average !== undefined ? formatUsageSpeed(average) : '—', 'session-speed'));
      sessionLine.appendChild(usageMessageStat('耗时', metrics && metrics.cumulativeDurationMs > 0 ? formatUsageDuration(metrics.cumulativeDurationMs) : '—', 'session-duration'));
      session.appendChild(sessionLine);
      var models = usageMessageModels(state);
      if (models.length) session.appendChild(usageMessageModelTable(models));
      pop.appendChild(session);
      return pop;
    }
    // 询问卡等待回答时，宿主状态会在「流式中 / 已完成」之间来回，最后一轮的身份
    // （以及模型表结构）随之每拍变化。整卡 replaceChild 会让固定展开的会话指标
    // 消失又出现，这里只认消息 id；会话块与图钉按需增删，不换整张卡。
    function usageMessageCardId(turn) {
      var id = String(turn && turn.lastAssistantId || '');
      var base = id.split('::')[0];
      return base || '__live__';
    }
    // 会话指标主机选择：候选轮次比当前主机更旧或相同（index 不大）就留在原卡，
    // 只有更新的一轮到来、或原卡已不在列表里，才把会话指标搬过去。
    function usageResolveSessionHost(assignments, candidateAgent, previousHost) {
      var list = Array.isArray(assignments) ? assignments : [];
      var entryFor = function (agent) {
        // assignments 按轮次顺序排列，同一节点以最后一条为准。
        for (var i = list.length - 1; i >= 0; i--) {
          if (list[i].agent === agent) return list[i];
        }
        return null;
      };
      var candidateEntry = candidateAgent ? entryFor(candidateAgent) : null;
      var hostId = previousHost && previousHost.id ? String(previousHost.id) : '';
      if (!hostId) return candidateEntry;
      var hostEntry = null;
      for (var h = 0; h < list.length; h++) {
        if (usageMessageCardId(list[h].turn) === hostId) { hostEntry = list[h]; break; }
      }
      if (!hostEntry) return candidateEntry;
      var candidateIndex = candidateEntry && candidateEntry.turn ? Number(candidateEntry.turn.index) : -1;
      if (!candidateEntry || candidateIndex <= (Number(previousHost.turnIndex) || 0)) return hostEntry;
      return candidateEntry;
    }
    function syncUsageMessageCardExtras(card, state, metrics, last, modelSig) {
      var head = card.querySelector('.wbs-message-usage-head');
      var more = card.querySelector('.wbs-message-usage-more');
      if (last && !more && head) head.appendChild(buildUsageMessageMore(messageUsagePinned));
      if (!last && more && more.parentNode) more.parentNode.removeChild(more);
      var pop = card.querySelector('.wbs-message-usage-pop');
      if (!last) {
        if (pop && pop.parentNode) pop.parentNode.removeChild(pop);
        card.removeAttribute('data-wbs-card-model-sig');
        return;
      }
      var sig = modelSig || '';
      if (!pop) {
        card.appendChild(buildUsageMessageSession(state, metrics));
        card.setAttribute('data-wbs-card-model-sig', sig);
        syncUsageMessagePin(card);
        return;
      }
      if (card.getAttribute('data-wbs-card-model-sig') === sig) return;
      // 模型表结构真的变了才重建展开层：它脱离文档流，换节点不影响正文高度。
      card.replaceChild(buildUsageMessageSession(state, metrics), pop);
      card.setAttribute('data-wbs-card-model-sig', sig);
    }
    // 模型明细的结构签名只在「最后一轮」需要：会话指标与模型表只挂最后一张卡。
    // 之前每张历史卡都会把整张模型表重新算一遍（含图标序列化、折扣窗口探测），
    // 长会话里 90% 的计算都是白做的。现在每拍只算一次，且只算最后一轮。
    function usageMessageModelSig(state) {
      var models = usageMessageModels(state);
      var parts = [];
      for (var i = 0; i < models.length; i++) {
        var info = usageModelRowInfo(models[i]);
        // 图标 / 倍率 / 折扣态一旦从「未知」变成「已知」，或折扣窗口翻转，
        // 就要重建一次；只是数字变（token、积分、倒计时）走原地补丁。
        parts.push([
          String(info.modelId || info.modelName || ''),
          info.rate === null ? '' : String(info.rate),
          info.rateSource,
          info.icon.length,
          info.tag,
          info.discount && info.discount.active ? '1' : '0',
        ].join(':'));
      }
      return parts.join(',');
    }
    // 结构签名只决定要不要重建节点；数字变化走原地改文本，避免 replaceChild 造成
    // 高度跳动（流式输出时每秒一次，长会话里会明显抽搐）。
    // 会话指标 / 模型表 / 图钉不再进签名：它们由 syncUsageMessageCardExtras 原地增删，
    // 否则询问卡等待回答时每拍签名翻转一次，固定的会话指标会反复消失又出现。
    function usageMessageCardStructure(turn, last, modelSig) {
      return usageMessageCardId(turn);
    }
    // 卡片强调色 5 秒缓存：每拍 getComputedStyle 会强制样式重算，
    // 主题切换时 applyUsageSliderStyle 会主动清空缓存。
    function usageCardAccent() {
      var now = Date.now();
      var cached = conversationUsage.cardAccent;
      if (cached && now - cached.at < 5000) return cached.value;
      var accent = '#4d6bfe';
      var popover = conversationUsage.popover;
      if (popover) {
        var accentValue = window.getComputedStyle(popover).getPropertyValue('--wbs-usage-accent');
        if (accentValue) accent = accentValue.trim() || accent;
      }
      conversationUsage.cardAccent = { value: accent, at: now };
      return accent;
    }
    function usageMessageSetText(node, value) {
      if (!node) return;
      var next = value === null || value === undefined || value === '' ? '—' : String(value);
      if (node.textContent !== next) node.textContent = next;
    }
    function usageMessageStatValue(card, key) {
      return card.querySelector('[data-wbs-stat="' + key + '"] .wbs-message-usage-stat-value');
    }
