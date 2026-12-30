    // ===== 重复副本管理：检查并合并同一账号下内容一致的重复成员 =====
    // 后端只移除 lineage member / mapping，不删除会话文件。
    function sessionDuplicateIssueCount(data) {
      var counts = (data && data.counts) || {};
      return (Number(counts.duplicateMembers) || 0) +
        (Number(counts.missingTargets) || 0) +
        (Number(counts.staleMembers) || 0) +
        (Number(counts.inconsistentMappings) || 0);
    }

    function closeSessionDuplicatesModal() {
      if (sessionsState.duplicateKeyHandler) {
        document.removeEventListener('keydown', sessionsState.duplicateKeyHandler, true);
        sessionsState.duplicateKeyHandler = null;
      }
      var mask = sessionsPane && sessionsPane.querySelector('#wbs-sess-duplicates-modal');
      if (mask) mask.remove();
    }

    function sessionDuplicateMemberHtml(groupIndex, member, memberIndex) {
      var title = member.customTitle || member.title || ' 无标题';
      var radioId = 'wbs-dup-radio-' + groupIndex + '-' + memberIndex;
      // 重复组只由仍存在的活副本组成，失效与软删成员各自归入独立分区。
      return '<div class="wbs-sess-dup-member">' +
        '<input type="radio" id="' + escAttr(radioId) + '" name="wbs-dup-keep-' + groupIndex + '" value="' + escAttr(member.id) + '" data-dup-keep' + (memberIndex === 0 ? ' checked' : '') + '>' +
        '<label class="wbs-sess-dup-member-main" for="' + escAttr(radioId) + '">' +
        '<span class="wbs-sess-dup-title">' + esc(title) + '</span>' +
        '<span class="wbs-sess-dup-sub">id: ' + esc(member.id) + '</span>' +
        '<span class="wbs-sess-dup-sub" title="' + escAttr(member.updatedAt || '') + '">更新: ' + esc(fmtHumanTime(member.updatedAt)) + '</span>' +
        '</label>' +
        '<button class="wbs-modal-btn wbs-sess-dup-merge" type="button" data-dup-merge data-dup-remove="' + escAttr(member.id) + '">合并到保留项</button>' +
        '</div>';
    }

    function sessionDuplicateGroupHtml(group, groupIndex) {
      var members = Array.isArray(group.members) ? group.members : [];
      return '<div class="wbs-sess-dup-group" data-dup-group data-dup-lineage="' + escAttr(group.lineageId) + '" data-dup-uid="' + escAttr(group.uid) + '">' +
        '<div class="wbs-sess-dup-group-head">会话组 ' + esc(group.lineageId) + ' 账号 ' + esc(group.uid) + '</div>' +
        members.map(function (member, memberIndex) {
          return sessionDuplicateMemberHtml(groupIndex, member, memberIndex);
        }).join('') +
        '</div>';
    }

    function syncSessionDuplicateMergeButtons(mask) {
      if (!mask) return;
      mask.querySelectorAll('[data-dup-group]').forEach(function (group) {
        var kept = group.querySelector('input[data-dup-keep]:checked');
        var keepId = kept ? kept.value : '';
        group.querySelectorAll('[data-dup-merge]').forEach(function (button) {
          var isKept = !!keepId && button.getAttribute('data-dup-remove') === keepId;
          button.disabled = isKept;
          button.title = isKept ? '当前会话已选择保留' : '将此副本合并到选中的保留项';
        });
      });
    }

    function renderSessionDuplicatesModal(data) {
      if (!sessionsPane) return;
      closeSessionDuplicatesModal();
      var counts = (data && data.counts) || {};
      var duplicateGroups = Array.isArray(data && data.duplicateMembers) ? data.duplicateMembers : [];
      var missingTargets = Array.isArray(data && data.missingTargets) ? data.missingTargets : [];
      var staleMembers = Array.isArray(data && data.staleMembers) ? data.staleMembers : [];
      var inconsistentMappings = Array.isArray(data && data.inconsistentMappings) ? data.inconsistentMappings : [];
      var duplicateCount = Number(counts.duplicateMembers) || 0;
      var missingCount = Number(counts.missingTargets) || 0;
      var staleCount = Number(counts.staleMembers) || 0;
      var deletedTargetCount = Number(counts.deletedTargets) || 0;
      var deletedMemberCount = Number(counts.softDeletedMembers) || 0;
      var inconsistentCount = Number(counts.inconsistentMappings) || 0;
      // 失效成员与失效映射都能靠清理接口收敛；重复组仍要用户逐组确认内容一致。
      var pruneable = staleCount + missingCount;

      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask';
      mask.id = 'wbs-sess-duplicates-modal';
      var html = '<div class="wbs-modal wbs-sess-dup-dialog" role="dialog" aria-modal="true" aria-labelledby="wbs-sess-dup-title">' +
        '<div class="wbs-modal-title" id="wbs-sess-dup-title">重复副本管理</div>' +
        '<div class="wbs-modal-body">' +
        '<div class="wbs-sess-dup-stats">' +
        '<span class="wbs-sess-dup-stat">重复成员组 <strong>' + duplicateCount + '</strong></span>' +
        '<span class="wbs-sess-dup-stat">失效成员 <strong>' + staleCount + '</strong></span>' +
        '<span class="wbs-sess-dup-stat">已删除副本 <strong>' + deletedMemberCount + '</strong></span>' +
        '<span class="wbs-sess-dup-stat">缺失目标 <strong>' + missingCount + '</strong></span>' +
        '<span class="wbs-sess-dup-stat">映射不一致 <strong>' + inconsistentCount + '</strong></span>' +
        '</div>' +
        '<div class="wbs-sess-dup-hint">选择要保留的会话后合并其他副本 只清同步记录不动会话文件</div>';
      if (deletedTargetCount > 0 || deletedMemberCount > 0) {
        html += '<div class="wbs-sess-dup-hint">已删除的副本与目标都可从回收站恢复 恢复后重新计入同步</div>';
      }
      if (duplicateGroups.length) {
        html += duplicateGroups.map(sessionDuplicateGroupHtml).join('');
        if (duplicateCount > duplicateGroups.length) {
          html += '<div class="wbs-sess-dup-hint">仅显示前 ' + duplicateGroups.length + ' 组重复成员</div>';
        }
      } else {
        html += '<div class="wbs-empty">没有可合并的重复成员</div>';
      }
      if (staleMembers.length) {
        html += '<div class="wbs-sess-dup-section"><div class="wbs-sess-dup-section-title">失效成员</div>' +
          staleMembers.map(function (item) {
            return '<div class="wbs-sess-dup-warn">会话组 ' + esc(item.lineageId) + ' 账号 ' + esc(item.uid) + ' 的会话 ' + esc(item.id) + ' 已不存在</div>';
          }).join('') +
          (staleCount > staleMembers.length ? '<div class="wbs-sess-dup-hint">仅显示前 ' + staleMembers.length + ' 条</div>' : '') +
          '</div>';
      }
      if (missingTargets.length) {
        html += '<div class="wbs-sess-dup-section"><div class="wbs-sess-dup-section-title">失效映射</div>' +
          missingTargets.map(function (item) {
            return '<div class="wbs-sess-dup-warn">会话组 ' + esc(item.lineageId) + ' 账号 ' + esc(item.targetUid) + ' → 会话 ' + esc(item.targetId) + ' 目标不存在</div>';
          }).join('') +
          (missingCount > missingTargets.length ? '<div class="wbs-sess-dup-hint">仅显示前 ' + missingTargets.length + ' 条</div>' : '') +
          '</div>';
      }
      if (inconsistentMappings.length) {
        html += '<div class="wbs-sess-dup-section"><div class="wbs-sess-dup-section-title">映射不一致</div>' +
          inconsistentMappings.map(function (item) {
            return '<div class="wbs-sess-dup-warn">会话组 ' + esc(item.lineageId) + ' 账号 ' + esc(item.targetUid) + ' → 会话 ' + esc(item.targetId) + (item.reason ? ' ' + esc(item.reason) : '') + '</div>';
          }).join('') +
          (inconsistentCount > inconsistentMappings.length ? '<div class="wbs-sess-dup-hint">仅显示前 ' + inconsistentMappings.length + ' 条</div>' : '') +
          '</div>';
      }
      html += '</div>' +
        '<div class="wbs-modal-actions">' +
        (pruneable ? '<button class="wbs-modal-btn wbs-modal-danger" type="button" data-dup-prune>清理失效记录</button>' : '') +
        '<button class="wbs-modal-btn" type="button" data-dup-close>关闭</button></div>' +
        '</div>';
      mask.innerHTML = html;
      sessionsPane.appendChild(mask);

      mask.addEventListener('click', function (event) {
        if (event.target === mask) { closeSessionDuplicatesModal(); return; }
        var button = event.target.closest ? event.target.closest('[data-dup-merge]') : null;
        if (!button || button.disabled) return;
        mergeSessionDuplicateMember(mask, button);
      });
      mask.addEventListener('change', function (event) {
        if (!event.target || !event.target.hasAttribute || !event.target.hasAttribute('data-dup-keep')) return;
        syncSessionDuplicateMergeButtons(mask);
      });
      var pruneButton = mask.querySelector('[data-dup-prune]');
      if (pruneButton) pruneButton.addEventListener('click', function () { pruneSessionDuplicateEntries(mask, pruneButton); });
      mask.querySelector('[data-dup-close]').addEventListener('click', closeSessionDuplicatesModal);

      // Escape 关闭：用捕获阶段阻止面板自身把 Escape 当成关闭面板。
      var keyHandler = function (event) {
        if (event.key !== 'Escape' || !mask.isConnected) return;
        event.preventDefault();
        event.stopPropagation();
        closeSessionDuplicatesModal();
      };
      document.addEventListener('keydown', keyHandler, true);
      sessionsState.duplicateKeyHandler = keyHandler;
      syncSessionDuplicateMergeButtons(mask);
      var closeButton = mask.querySelector('[data-dup-close]');
      if (closeButton) closeButton.focus();
    }

    // 清理接口只摘除指向已不存在会话的同步记录，不碰任何会话文件；
    // 与合并一样需要确认，确认前先列出将移除的失效记录，完成后重新拉审计。
    function pruneSessionDuplicateEntries(mask, button) {
      if (!mask || !button || button.disabled) return;
      function tr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
      var previousText = button.textContent;
      button.disabled = true;
      button.textContent = tr('核对中');
      previewEnsureAccounts().then(function (accounts) {
        return api('/api/sessions/duplicates/prune', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ preview: true }),
        }).then(function (plan) { return { plan: plan || {}, accounts: accounts }; });
      }).then(function (pack) {
        if (!mask.isConnected) return;
        button.disabled = false;
        button.textContent = previousText || tr('清理失效记录');
        var plan = pack.plan;
        var details = plan.plan || {};
        var members = Array.isArray(details.members) ? details.members : [];
        var lineages = Array.isArray(details.lineages) ? details.lineages : [];
        var copies = Array.isArray(details.copies) ? details.copies : [];
        var indexes = Array.isArray(details.indexes) ? details.indexes : [];
        var removedMembers = Number(plan.removedMembers) || members.length;
        var removedLineages = Number(plan.removedLineages) || lineages.length;
        var removedCopies = Number(plan.removedCopies) || copies.length;
        var removedIndexes = Number(plan.removedIndexes) || indexes.length;
        if (!members.length && !lineages.length && !copies.length && !indexes.length &&
            !removedMembers && !removedLineages && !removedCopies && !removedIndexes) {
          toast('没有可清理的失效同步记录', false, root);
          return;
        }
        var rows = [];
        lineages.forEach(function (lineageId) {
          rows.push({ title: tr('空会话组 ' + String(lineageId)), sub: tr('没有成员') });
        });
        members.forEach(function (item) {
          rows.push({
            title: tr('失效成员 ' + String(item.id || '')),
            sub: tr('所属账号') + ' ' + previewAccountLabel(item.uid, pack.accounts) + ' ' + tr('会话组 ' + String(item.lineageId || '')),
          });
        });
        copies.forEach(function (item) {
          rows.push({
            title: tr('失效映射 ' + String(item.targetId || '')),
            sub: tr('所属账号') + ' ' + previewAccountLabel(item.targetUid, pack.accounts) + ' ' + tr('会话组 ' + String(item.lineageId || '')),
          });
        });
        indexes.forEach(function (item) {
          rows.push({
            title: tr('失效索引 ' + String(item.id || '')),
            sub: tr('所属账号') + ' ' + previewAccountLabel(item.uid, pack.accounts) + ' ' + tr('会话组 ' + String(item.lineageId || '')),
          });
        });
        var shown = rows.slice(0, 100);
        var more = rows.length > shown.length ? tr('仅列出前 ' + shown.length + ' 个 共 ' + rows.length + ' 个') : '';
        wbsConfirm({
          title: tr('清理失效同步记录'),
          lines: [
            tr('只移除指向已不存在会话的同步记录 不删除会话文件'),
            tr('将移除失效成员 ' + removedMembers + ' 个 失效会话组 ' + removedLineages + ' 个 映射 ' + removedCopies + ' 个 索引 ' + removedIndexes + ' 个'),
          ],
          list: shown,
          listMore: more,
          okText: tr('清理'),
          onConfirm: function () { pruneSessionDuplicateEntriesConfirmed(mask, button); },
        });
      }).catch(function (error) {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = previousText || '清理失效记录';
        }
        toast('读取失效同步记录失败 ' + ((error && error.message) || error), true, root);
      });
    }
    function pruneSessionDuplicateEntriesConfirmed(mask, button) {
      button.disabled = true;
      button.textContent = '清理中';
      api('/api/sessions/duplicates/prune', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      }).then(function () {
        toast('已清理失效记录', false, root);
        loadSessions();
        return api('/api/sessions/duplicates').then(function (next) {
          if (!mask.isConnected) return;
          if (sessionDuplicateIssueCount(next) === 0) closeSessionDuplicatesModal();
          else renderSessionDuplicatesModal(next);
        }, function () {
          if (!mask.isConnected) return;
          button.disabled = false;
          button.textContent = '清理失效记录';
          toast('已清理 但重新检查重复副本失败 请稍后重试', true, root);
        });
      }).catch(function (error) {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = '清理失效记录';
        }
        toast((error && error.message) || '清理失败', true, root);
      });
    }

    function mergeSessionDuplicateMember(mask, button) {
      var group = button.closest ? button.closest('[data-dup-group]') : null;
      if (!group) return;
      var kept = group.querySelector('input[data-dup-keep]:checked');
      var keepId = kept ? kept.value : '';
      var removeId = button.getAttribute('data-dup-remove') || '';
      var lineageId = group.getAttribute('data-dup-lineage') || '';
      var uid = group.getAttribute('data-dup-uid') || '';
      if (!keepId || !removeId) { toast('请先选择要保留的会话', true, root); return; }
      if (keepId === removeId) { toast('请选择另一个会话作为保留项', true, root); return; }
      wbsConfirm({
        title: '合并重复副本',
        lines: [
          { text: '保留会话', value: keepId },
          { text: '移除会话', value: removeId },
          '只移除该副本的同步记录 不删除会话文件',
        ],
        okText: '合并',
        onConfirm: function () {
          button.disabled = true;
          button.textContent = '合并中';
          api('/api/sessions/duplicates/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, lineageId: lineageId, uid: uid, keepId: keepId, removeId: removeId }),
      }).then(function () {
        toast('已合并重复副本', false, root);
        loadSessions();
        // 重新拉取审计：仍有问题就重建列表，全部清理完成则关闭弹窗。
        return api('/api/sessions/duplicates').then(function (next) {
          if (!mask.isConnected) return;
          if (sessionDuplicateIssueCount(next) === 0) closeSessionDuplicatesModal();
          else renderSessionDuplicatesModal(next);
        }, function () {
          if (!mask.isConnected) return;
          button.disabled = false;
          button.textContent = '合并到保留项';
          toast('已合并 但重新检查重复副本失败 请稍后重试', true, root);
        });
      }).catch(function (error) {
        // 409（两侧内容不同）等错误：保留双方，只提示后端错误。
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = '合并到保留项';
        }
        toast((error && error.message) || '合并失败', true, root);
        });
      },
      });
    }

    function openSessionDuplicatesModal() {
      if (!sessionsPane) return;
      closeSessionDuplicatesModal();
      return api('/api/sessions/duplicates').then(function (data) {
        if (!alive) return;
        if (sessionDuplicateIssueCount(data) === 0) {
          toast('未发现重复副本', false, root);
          return;
        }
        renderSessionDuplicatesModal(data);
      }).catch(function (error) {
        toast('检查重复副本失败 ' + ((error && error.message) || error), true, root);
      });
    }

    // 共享会话池开启时，所有账号共用同一份会话，服务端会拒绝单条复制。
    // 旧实现直接隐藏同步入口，表现为「同步按钮点不动」。这里改为明确说明
    // 原因，并在用户确认后关闭共享池再继续同步；关闭动作不改动会话数据。
    function openPoolSyncGate(ids) {
      if (!sessionsPane || !ids || !ids.length) return;
      // 会话面板作用域里没有全局 t()，这里自带翻译函数。
      function tr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      if (!titleEl || !body || !okBtn) return;
      var pending = false;
      titleEl.textContent = tr('同步前需要关闭共享会话池');
      body.innerHTML = '<div class="wbs-sess-pool-gate">' +
        esc(tr('共享会话池开启时所有账号共用同一份会话 切换账号只转移归属 单条同步无法指定目标账号 关闭共享会话池不会删除或改动会话数据 各账号将恢复独立的会话列表')) +
        '</div>';
      okBtn.textContent = tr('关闭并继续');
      okBtn.disabled = false;
      okBtn.classList.remove('wbs-modal-danger');
      showSessModal(true);
      okBtn.onclick = function () {
        if (pending) return;
        pending = true;
        okBtn.disabled = true;
        api('/api/sessions/shared-pool', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }).then(function (d) {
          sessionsState.sharedPool = (d && d.sharedPool) || Object.assign({}, sessionsState.sharedPool, { enabled: false });
          updateSharedPoolButton();
          // 关池后服务端档位已变：清掉 30 秒缓存，下次打开同步设置会重读，
          // 不能还显示关池前的「共享会话池」。
          sessionsState.syncSettingsAt = 0;
          pending = false;
          showSessModal(false);
          renderSessions();
          updateSessCount();
          toast(tr('共享会话池已关闭 可以继续同步'), false, root);
          openCopyModal(ids);
        }).catch(function (e) {
          pending = false;
          okBtn.disabled = false;
          toast('关闭共享会话池失败: ' + ((e && e.message) || e), true, root);
        });
      };
    }
    // 迁移弹窗：选目标账号
    // 复制弹窗：选目标账号（复制，非迁移——原会话保留）
    function openCopyModal(ids) {
      if (!ids || !ids.length) return;
      if (isSharedPoolEnabledUI()) {
        openPoolSyncGate(ids);
        return;
      }
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var reqSerial = (sessionsPane.__wbsCopyReqSerial || 0) + 1;
      sessionsPane.__wbsCopyReqSerial = reqSerial;
      // 账号列表到达前先禁用确定按钮，避免点击落到上一个弹窗残留的 onclick 上。
      okBtn.textContent = '确定';
      okBtn.disabled = true;
      okBtn.onclick = null;
      okBtn.classList.remove('wbs-modal-danger');
      titleEl.textContent = '同步 ' + ids.length + ' 个会话到';
      body.innerHTML = '<div class="wbs-empty">加载账号中</div>';
      showSessModal(true);
      api('/api/accounts').then(function (d) {
        if (sessionsPane.__wbsCopyReqSerial !== reqSerial) return;
        var accts = (d && d.accounts) || [];
        var curUid = (d && d.current && d.current.uid) || '';
        // 多账号同步：只有全部选中会话都属于同一个账号时，该账号才没有可同步
        // 内容（复制到原账号会被服务端跳过）。跨账号勾选时每个账号都能承接其他
        // 账号的会话，不能把所有所属账号整组排除，否则多账号全选后没有目标可选；
        // 属于目标账号的那几条由服务端按 skipped 计数跳过。
        var selectedRows = [];
        sessionsState.list.forEach(function (s) {
          if (ids.indexOf(s.id) !== -1) selectedRows.push(s);
        });
        var ownerUids = {};
        var ownersComplete = selectedRows.length > 0;
        selectedRows.forEach(function (s) {
          var owner = String(s.user_id || '').trim();
          if (owner) ownerUids[owner] = true; else ownersComplete = false;
        });
        var ownerList = Object.keys(ownerUids);
        var excludedUid = ownersComplete && ownerList.length === 1 ? ownerList[0] : '';
        if (!ownerList.length && curUid) excludedUid = curUid; // 兜底：选中会话都没有归属信息时排除当前账号
        var targets = accts.filter(function (a) { return a.uid !== excludedUid; });
        if (!targets.length) {
          body.innerHTML = '<div class="wbs-empty">无可同步的目标账号 已排除会话所属账号</div>';
        } else {
          body.innerHTML = '<select class="wbs-sess-select wbs-sess-target" id="wbs-sess-target" title="选择目标账号">' +
            '<option value="">选择目标账号</option>' +
            targets.map(function (a) {
              return '<option value="' + escAttr(a.uid) + '">' + esc(resolveAccountLabel(a, a.uid)) + '</option>';
            }).join('') +
            '</select>' +
            (ownerList.length > 1
              ? '<div class="wbs-sess-copy-note">' + esc('已选会话来自 {n} 个账号 属于目标账号的会话会自动跳过'.replace('{n}', String(ownerList.length))) + '</div>'
              : '');
          okBtn.disabled = false;
        }
        okBtn.onclick = function () {
          var sel = body.querySelector('#wbs-sess-target');
          if (!sel || !sel.value) { toast('请选择目标账号', true, root); return; }
          api('/api/sessions/copy', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids: ids, targetUid: sel.value }),
          }).then(function (result) {
            // [CodeBuddy 会话同步] 主窗口历史记录按工作区隔离：cwd 与当前窗口工作区不同的
            // 会话不会出现在本窗口历史里（CodeBuddy 设计，非同步失败）。同工作区会话已由
            // daemon 的 reloadIdeWorkbenchWindows 让侧边栏立即可见；跨工作区只作提示。
            var currentWorkspaceName = '';
            var titleMatch = /^([^–]+?)\s+-\s+CodeBuddy/.exec(String(document.title || ''));
            if (titleMatch) currentWorkspaceName = titleMatch[1].trim();
            var crossWorkspace = currentWorkspaceName && sessionsState.list.some(function (s) {
              if (ids.indexOf(s.id) === -1 || !s.cwd) return false;
              var folder = String(s.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
              return folder !== currentWorkspaceName;
            });
            var skippedCount = Number(result && result.skipped) || 0;
            toast(sessionCopySummaryText(result) +
              (skippedCount > 0 ? ' ' + ('跳过 {n} 个已在目标账号的会话'.replace('{n}', String(skippedCount))) : '') +
              (crossWorkspace && (Number(result && result.copied) || 0) > 0
                ? ' 跨工作区会话请在对应项目窗口的历史中查看' : ''), false, root);
            showSessModal(false);
            loadSessions();
          }).catch(function (e) {
            toast('同步失败: ' + (e.message || e), true, root);
          });
        };
      }).catch(function (e) {
        toast('加载账号失败: ' + (e.message || e), true, root);
      });
    }
    // 删除弹窗：确认框（真实删除，弹窗内警示不可恢复）
    function openPurgeDeletedModal() {
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      if (!titleEl || !body || !okBtn || !cancelBtn) return;
      function tr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
      var pending = false;
      var previewReady = false;
      // 账号未知时不能悄悄按“全部账号”清理；在确认文案里明确写出范围，
      // 用户点下「永久清理」即视为对全部账号的显式确认。
      var targetUid = sessionsState.uid === undefined ? sessionsState.currentUid : sessionsState.uid;
      var allAccounts = !targetUid;
      var loadSerial = (sessionsPane.__wbsPurgeSerial || 0) + 1;
      sessionsPane.__wbsPurgeSerial = loadSerial;
      titleEl.textContent = tr('永久清理已删除会话');
      body.textContent = tr('正在核对删除范围');
      okBtn.textContent = tr('永久清理');
      okBtn.disabled = true;
      okBtn.classList.remove('is-loading');
      okBtn.removeAttribute('aria-busy');
      showSessModal(true);
      var submit = function () {
        if (pending || !previewReady) return;
        pending = true;
        okBtn.disabled = true;
        okBtn.textContent = tr('清理中');
        okBtn.classList.add('is-loading');
        okBtn.setAttribute('aria-busy', 'true');
        var payload = JSON.stringify({ uid: targetUid || '', allAccounts: allAccounts });
        api('/api/sessions/purge-deleted', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: payload,
        }).then(function (result) {
          var purged = Number(result && result.purged) || 0;
          var skipped = Number(result && result.skipped) || 0;
          var hasMore = !!(result && result.hasMore);
          if (!purged) {
            toast(skipped ? ('有 ' + skipped + ' 个已删除会话缺少账号归属 未清理') : '没有需要清理的已删除会话', false, root);
          } else {
            toast('已永久清理 ' + purged + ' 个会话 ' + (Number(result.filesRemoved) || 0) + ' 项文件' +
              (skipped ? ' 跳过 ' + skipped + ' 个无账号归属会话' : '') +
              (hasMore ? ' 还有更多 请再次清理' : ''), false, root);
          }
          if (okBtn.onclick === submit) showSessModal(false);
          loadSessions();
        }).catch(function (error) {
          var message = String((error && error.message) || error);
          if (message === 'not found' || (error && error.payload && error.payload.error === 'not found')) {
            toast('当前 daemon 还是旧版本 未加载清理接口 请完全退出并重新打开 ' + WBS_BRAND + ' 后重试', true, root);
            return;
          }
          toast('清理失败 ' + message, true, root);
        }).finally(function () {
          pending = false;
          if (okBtn.onclick === submit) {
            okBtn.classList.remove('is-loading');
            okBtn.removeAttribute('aria-busy');
            okBtn.disabled = false;
            okBtn.textContent = tr('永久清理');
          }
        });
      };
      okBtn.onclick = submit;
      cancelBtn.focus();
      function purgePreviewRows(items, accounts) {
        return (Array.isArray(items) ? items : []).map(function (item) {
          var title = String(item.customTitle || item.title || tr('无标题'));
          var sub = tr('所属账号') + ' ' + previewAccountLabel(item.userId, accounts);
          var deleted = wbsFormatListTime(item.deletedAt);
          if (deleted) sub += ' ' + tr('删除于') + ' ' + deleted;
          if (item.cascade) sub += ' ' + tr('同源副本');
          sub += ' ' + String(item.id || '');
          return { title: title, sub: sub };
        });
      }
      function purgeListHtml(items, more) {
        if (!items.length && !more) return '';
        var rows = items.map(function (item) {
          return '<div class="wbs-confirm-list-item" role="listitem">' +
            '<div class="wbs-confirm-list-main" data-wbs-i18n-skip="1">' + esc(String(item.title == null ? '' : item.title)) + '</div>' +
            (item.sub ? '<div class="wbs-confirm-list-sub" data-wbs-i18n-skip="1">' + esc(String(item.sub)) + '</div>' : '') +
            '</div>';
        }).join('');
        return (rows ? '<div class="wbs-confirm-list" role="list">' + rows + '</div>' : '') +
          (more ? '<div class="wbs-confirm-list-more" data-wbs-i18n-skip="1">' + esc(String(more)) + '</div>' : '');
      }
      previewEnsureAccounts().then(function (accounts) {
        return api('/api/sessions/purge-deleted', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uid: targetUid || '', allAccounts: allAccounts, preview: true }),
        }).then(function (result) { return { result: result || {}, accounts: accounts }; });
      }).then(function (pack) {
        if (sessionsPane.__wbsPurgeSerial !== loadSerial || okBtn.onclick !== submit) return;
        var result = pack.result;
        var items = Array.isArray(result.items) ? result.items : [];
        var total = Number(result.total) || items.length;
        if (!total && !items.length) {
          body.textContent = tr('没有需要清理的已删除会话');
          okBtn.disabled = true;
          return;
        }
        var rows = purgePreviewRows(items, pack.accounts);
        var lines = [
          tr('官方客户端的删除只写入 deleted_at 标记 会话行和消息与附件文件仍留在本机 此操作会永久删除这些已标记删除的会话及其本地文件 不可恢复 正常会话不受影响'),
          tr('将永久清理 ' + total + ' 个会话 其中同源副本 ' + (Number(result.cascaded) || 0) + ' 个'),
        ];
        if (allAccounts) lines.push(tr('当前未识别登录账号 本次会清理本机全部账号的已删除会话'));
        if (Number(result.skipped) > 0) lines.push(tr('有 ' + (Number(result.skipped) || 0) + ' 个已删除会话缺少账号归属 不会清理'));
        if (result.hasMore) lines.push(tr('本批之后还有更多已删除会话'));
        var more = total > rows.length ? tr('仅列出前 ' + rows.length + ' 个 共 ' + total + ' 个') : '';
        body.innerHTML = lines.map(function (line) { return '<div>' + esc(line) + '</div>'; }).join('') + purgeListHtml(rows, more);
        previewReady = true;
        okBtn.disabled = false;
      }).catch(function (error) {
        if (sessionsPane.__wbsPurgeSerial !== loadSerial || okBtn.onclick !== submit) return;
        body.textContent = tr('无法核对删除范围 请关闭后重试');
        okBtn.disabled = true;
        toast('读取清理范围失败 ' + ((error && error.message) || error), true, root);
      });
    }
    // 删除即同步：开启自动同步后，删除和新增一样要在所有账号一起生效，所以这里
    // 没有「只删当前账号」的选项，一律按同源关系展开全部副本。
    // 删除前必须走两级提示：第一级只核对范围与账号数；第二级单独说明后果（跨账号、
    // 不可恢复），把按钮换成红色危险样式并短暂禁用，避免连点两下跳过提示。
    function openDeleteModal(ids) {
      ids = ids.slice();
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      // 会话面板作用域里没有外层 t()，这里自带翻译函数。
      function tr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
      var confirmed = false;
      var pending = false;
      var previewToken = null;
      var previewTotal = 0;
      var previewAccounts = 0;
      var previewBytes = 0;
      var previewKept = 0;
      var armTimer = null;
      var stepStartedAt = 0;
      function clearArmTimer() {
        if (armTimer) { clearTimeout(armTimer); armTimer = null; }
      }
      function resetOkButton() {
        clearArmTimer();
        okBtn.classList.remove('wbs-modal-danger');
        okBtn.disabled = false;
        okBtn.classList.remove('is-loading');
        okBtn.removeAttribute('aria-busy');
      }
      // 删除失败时优先后端脱敏后的真实原因，取不到再退回通用文案，
      // 避免用户只能看到「删除会话失败」而无法区分是占用、回滚还是数据异常。
      function deleteFailureText(error) {
        var payload = error && error.payload;
        var detail = payload && typeof payload.detail === 'string' ? payload.detail.trim() : '';
        if (detail) return detail;
        return String((error && error.message) || error || '未知错误');
      }
      function loadDeletePreview() {
        previewToken = null;
        confirmed = false;
        previewTotal = 0;
        previewAccounts = 0;
        previewBytes = 0;
        previewKept = 0;
        stepStartedAt = 0;
        resetOkButton();
        titleEl.textContent = tr('删除 ' + ids.length + ' 个会话');
        okBtn.textContent = tr('继续确认');
        okBtn.disabled = true;
        body.textContent = tr('正在核对删除范围');
        api('/api/sessions/delete', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          // 范围只含当前仍连接的副本：断联账号那份保留并独立，不再跟着一起删。
          body: JSON.stringify({ ids: ids, scope: 'connected', preview: true }),
        }).then(function (data) {
          if (okBtn.onclick !== submit) return;
          previewToken = data.previewToken;
          previewTotal = Number(data.total) || 0;
          previewAccounts = Number(data.accounts) || 0;
          previewBytes = Number(data.bytes) || 0;
          previewKept = Number(data.keptDisconnected) || 0;
          body.textContent = tr('将删除 ' + previewTotal + ' 个会话 涉及 ' + previewAccounts + ' 个账号 共 ' + sessionCopySizeText(previewBytes) + '') +
            (previewKept > 0 ? tr('另有 ' + previewKept + ' 份已断联的账号副本会保留') : '') +
            tr('包含所选会话和当前仍连接账号的副本 删除无法撤销');
          okBtn.disabled = !previewToken || !previewTotal;
        }).catch(function (error) {
          if (okBtn.onclick !== submit) return;
          body.textContent = tr('无法核对删除范围 请关闭后重试');
          toast('删除失败: ' + deleteFailureText(error), true, root);
        });
      }
      // 第二级提示：这一屏只讲后果，并让「永久删除」变成红色危险按钮。
      function showFinalWarning() {
        confirmed = true;
        stepStartedAt = Date.now();
        titleEl.textContent = tr('再次确认永久删除');
        body.innerHTML =
          '<div class="wbs-modal-warn">' + tr('删除后无法恢复') + '</div>' +
          '<div>' + tr('将删除 ' + previewTotal + ' 个会话 涉及 ' + previewAccounts + ' 个账号 共 ' + sessionCopySizeText(previewBytes) + '') + '</div>' +
          '<div class="wbs-modal-sub">' + tr('当前仍连接账号里的同源会话 消息文件和本地缓存会一起删除 之后的同步也不会重新生成') + '</div>' +
          '<div class="wbs-modal-sub">' + tr('已断联账号的副本会保留并独立 不再随源会话更新') + '</div>' +
          '<div class="wbs-modal-sub">' + tr('如果还要保留其中任一会话 请点取消') + '</div>';
        okBtn.textContent = tr('永久删除');
        okBtn.classList.add('wbs-modal-danger');
        // 先禁用再启用：连点两下「继续确认」不能直接跳过这一屏，至少要看一次后果。
        okBtn.disabled = true;
        cancelBtn.focus();
        armTimer = setTimeout(function () {
          armTimer = null;
          if (okBtn.onclick === submit && confirmed && !pending) okBtn.disabled = false;
        }, 700);
      }
      var submit = function () {
        if (pending || !previewToken || okBtn.disabled) return;
        if (!confirmed) { showFinalWarning(); return; }
        if (Date.now() - stepStartedAt < 350) return;
        pending = true;
        okBtn.disabled = true;
        okBtn.textContent = tr('删除中');
        okBtn.classList.add('is-loading');
        okBtn.setAttribute('aria-busy', 'true');
        api('/api/sessions/delete', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: ids, scope: 'connected', previewToken: previewToken }),
        }).then(function (d) {
          var extra = (d && d.cascaded) ? ' 含关联副本 ' + d.cascaded + ' 个' : '';
          toast('已删除 ' + ((d && typeof d.deleted === 'number') ? d.deleted : ids.length) + ' 个会话' + extra, false, root);
          if (okBtn.onclick === submit) showSessModal(false);
          loadSessions();
        }).catch(function (error) {
          toast('删除失败: ' + deleteFailureText(error), true, root);
          if (okBtn.onclick === submit) loadDeletePreview();
        }).finally(function () {
          pending = false;
          if (okBtn.onclick === submit) {
            okBtn.classList.remove('is-loading');
            okBtn.removeAttribute('aria-busy');
          }
        });
      };
      resetOkButton();
      cancelBtn.disabled = false;
      titleEl.textContent = tr('删除 ' + ids.length + ' 个会话');
      okBtn.textContent = tr('继续确认');
      okBtn.disabled = true;
      showSessModal(true);
      okBtn.onclick = submit;
      loadDeletePreview();
      cancelBtn.focus();
    }
    function selectedSessIds() {
      return filteredSessions().filter(function (s) { return sessionsState.selected[s.id]; }).map(function (s) { return s.id; });
    }
    function showSessModal(show) {
      // 共享池开启/恢复包含备份和文件覆盖，进行中禁止用遮罩/Esc 关闭弹窗。
      if (!show && sessionsState && (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy)) return;
      var mask = sessionsPane.querySelector('#wbs-sess-modal');
      if (!mask) return;
      if (show) {
        // 打开前记住焦点所在元素，关闭时归还，避免焦点留在一个已隐藏的触发控件上。
        if (mask.hidden) sessionsState.modalReturnFocus = document.activeElement;
        mask.hidden = false;
        // Esc / Tab 监听挂在遮罩上，焦点必须先进入弹窗内部，否则事件收不到。
        setBuildTimeout(function () {
          if (!mask.isConnected || mask.hidden) return;
          var target = sessPopupControls(mask)[0];
          if (target) target.focus();
        }, 0);
        return;
      }
      var wasOpen = !mask.hidden;
      mask.hidden = true;
      // 关掉即视为放弃：确认前先画出去的档位与勾选要退回真实值。
      // 点「确定」的路径会先撤掉这个钩子，不会走到这里。
      if (wasOpen && sessionsState.syncRiskCancel) {
        var riskCancel = sessionsState.syncRiskCancel;
        sessionsState.syncRiskCancel = null;
        riskCancel();
      }
      // 关闭时作废进行中的异步弹窗加载，避免旧响应覆盖下一个弹窗的内容。
      sessionsPane.__wbsCopyReqSerial = (sessionsPane.__wbsCopyReqSerial || 0) + 1;
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      if (okBtn) {
        okBtn.onclick = null;
        okBtn.classList.remove('wbs-modal-danger', 'is-loading');
        okBtn.removeAttribute('aria-busy');
        okBtn.disabled = false;
      }
      // 本来就没开着（重复关闭）就不要抢焦点，否则会把焦点从用户刚点的地方挪走。
      if (!wasOpen) { sessionsState.modalReturnFocus = null; return; }
      var back = sessionsState.modalReturnFocus;
      sessionsState.modalReturnFocus = null;
      if (back && back.isConnected && back.focus && !mask.contains(back)) { back.focus(); return; }
      // 打开前的元素没了（列表重绘等），回退到批量按钮，再回退到会话列表。
      var batchBtn = sessionsPane.querySelector('#wbs-sess-batch');
      var fallback = (batchBtn && batchBtn.offsetParent !== null)
        ? batchBtn
        : sessionsPane.querySelector('#wbs-sess-list');
      if (fallback && fallback.focus) {
        if (fallback.id === 'wbs-sess-list' && !fallback.hasAttribute('tabindex')) fallback.setAttribute('tabindex', '-1');
        fallback.focus();
      }
    }

    // 模型额度：守护进程给的整张表按行渲染。免费行有官方剩余百分比与重置时间，
    // 其余模型按反推额度给出同一套说法，命中限流的带恢复时间。字段缺失的部分不猜，
    // 整张表都读不到时才退到宿主 freeQuota 顶当前模型一行。
    function usageModelQuotaNum(value) {
      // JSON 里缺额度是 null，Number(null) 会变成 0，必须先挡掉再转数字。
      if (value === null || value === undefined || value === '') return null;
      var n = Number(value);
      return isFinite(n) ? n : null;
    }
    function usageModelQuotaRows() {
      var rows = [];
      var list = modelQuotaOfficial.models || [];
      for (var i = 0; i < list.length; i++) {
        var entry = list[i];
        if (!entry || !entry.id) continue;
        var percent = usageModelQuotaNum(entry.remainPercent);
        var creditUsing = entry.creditUsing === true || String(entry.status || '') === 'creditUsing';
        var paidCounterpart = !!entry.freePairId && !entry.freeId;
        var creditPercent = usageModelQuotaNum(entry.creditPercent);
        var estimatePercent = usageModelQuotaNum(entry.estimatePercent);
        var estimateQuota = usageModelQuotaNum(entry.estimateQuota);
        var estimateQuotaTokens = usageModelQuotaNum(entry.estimateQuotaTokens);
        var estimateUsed = usageModelQuotaNum(entry.estimateUsed);
        var estimateUsedTokens = usageModelQuotaNum(entry.estimateUsedTokens);
        var estimateResetAt = usageModelQuotaNum(entry.estimateResetAt) || 0;
        var limitResetAt = usageModelQuotaNum(entry.limitResetAt) || 0;
        var limitReason = usageModelQuotaNum(entry.limitReason) || 0;
        var freeResetAt = usageModelQuotaNum(entry.freeResetAt) || 0;
        if (creditUsing || paidCounterpart) {
          // 免费额度与积分额度独立：花积分时改看配对模型反推出来的积分额度；
          // 还没反推过就留空走估算提示，不再沿用免费额度的 0%，也不假装满额。
          var creditQuota = usageModelQuotaNum(entry.creditQuota);
          var creditQuotaTokens = usageModelQuotaNum(entry.creditQuotaTokens);
          estimatePercent = creditPercent;
          estimateQuota = creditUsing ? creditQuota : (creditQuota !== null ? creditQuota : estimateQuota);
          estimateQuotaTokens = creditUsing ? creditQuotaTokens : (creditQuotaTokens !== null ? creditQuotaTokens : estimateQuotaTokens);
          estimateUsed = usageModelQuotaNum(entry.creditUsed);
          estimateUsedTokens = usageModelQuotaNum(entry.creditUsedTokens);
          estimateResetAt = usageModelQuotaNum(entry.creditResetAt) || 0;
          if (!freeResetAt) freeResetAt = usageModelQuotaNum(entry.resetAt) || 0;
          if (creditUsing) {
            // 宿主标记 creditUsing 时不再显示免费额度百分比与免费 6004 限流。
            percent = null;
            limitResetAt = 0;
            limitReason = 0;
          }
        }
        // 悬浮表格要同时列出免费额度与积分额度两份独立额度：免费行自带积分额度估值，
        // 积分行与 creditUsing 行按配对 freeId 找回免费行的 token 总额估值与官方剩余比例。
        var hasFreeQuota = !!entry.freeId || !!entry.freePairId || creditUsing;
        var freeRemainPct = null;
        var freeTotalTokens = null;
        if (entry.freeId && !creditUsing) {
          freeRemainPct = usageModelQuotaNum(entry.remainPercent);
          if (freeRemainPct === null) freeRemainPct = usageModelQuotaNum(entry.estimatePercent);
          freeTotalTokens = usageModelQuotaNum(entry.estimateQuotaTokens);
        } else if (hasFreeQuota) {
          freeRemainPct = usageModelQuotaNum(entry.freeRemainPercent);
          var pairFreeKey = usagePopoverQuotaKey(creditUsing ? entry.freeId : entry.freePairId);
          for (var fi = 0; fi < list.length; fi++) {
            var pairFree = list[fi];
            if (pairFree && pairFree.freeId && usagePopoverQuotaKey(pairFree.freeId) === pairFreeKey) {
              freeTotalTokens = usageModelQuotaNum(pairFree.estimateQuotaTokens);
              if (freeRemainPct === null) freeRemainPct = usageModelQuotaNum(pairFree.remainPercent);
              break;
            }
          }
          if (creditUsing && freeRemainPct === null) freeRemainPct = usageModelQuotaNum(entry.remainPercent);
        }
        var creditTotalForTip = estimateQuota;
        var creditTokensForTip = estimateQuotaTokens;
        var creditPctForTip = estimatePercent !== null ? estimatePercent : (percent !== null ? percent : creditPercent);
        if (entry.freeId && !creditUsing) {
          creditTotalForTip = usageModelQuotaNum(entry.creditQuota);
          creditTokensForTip = usageModelQuotaNum(entry.creditQuotaTokens);
          creditPctForTip = creditPercent;
        }
        rows.push({
          id: String(entry.id || ''),
          freeId: String(entry.freeId || ''),
          paidId: String(entry.paidId || ''),
          freePairId: String(entry.freePairId || ''),
          name: String(entry.name || entry.id),
          free: !!entry.freeId && !creditUsing,
          percent: percent === null ? null : Math.max(0, Math.min(100, Math.floor(percent))),
          resetAt: creditUsing ? 0 : (usageModelQuotaNum(entry.resetAt) || 0),
          freeResetAt: freeResetAt,
          exhausted: percent !== null && percent <= 0,
          rate: usageModelQuotaNum(entry.creditRate),
          today: Math.max(0, usageModelQuotaNum(entry.todayCredits) || 0),
          // 账号当日该模型 token 累加：悬浮换算的比值源，与当前对话无关。
          dayTokens: Math.max(0, usageModelQuotaNum(entry.dayTokens) || 0),
          limitResetAt: limitResetAt,
          limitReason: limitReason,
          estimateQuota: estimateQuota,
          estimateQuotaTokens: estimateQuotaTokens,
          estimateUsed: estimateUsed,
          estimateUsedTokens: estimateUsedTokens,
          estimatePercent: estimatePercent,
          estimateResetAt: estimateResetAt,
          creditUsing: creditUsing,
          paidCounterpart: paidCounterpart,
          creditPercent: creditPercent,
          creditQuota: usageModelQuotaNum(entry.creditQuota),
          creditQuotaTokens: usageModelQuotaNum(entry.creditQuotaTokens),
          hasFreeQuota: hasFreeQuota,
          freeRemainPct: freeRemainPct,
          freeTotalTokens: freeTotalTokens,
          creditTotalForTip: creditTotalForTip,
          creditTokensForTip: creditTokensForTip,
          creditPctForTip: creditPctForTip,
        });
      }
      return rows;
    }
    // 额度条悬浮换算：剩余额度按「反推总额度 × 剩余百分比」得到剩余积分与剩余 token。
    // 积分额度与 token 额度在撞到 6004 限额时由守护进程按同一个 24 小时窗口一起反推
    // 并落库（token 含子智能体），这里直接按剩余比例乘，不再拿当日 token/积分 比值
    // 反推：比值口径随当天用量浮动，且与额度本身不是同一窗口。没有总额度、没有
    // token 额度或耗尽时不编数字，只给能算的那一半。
    function usageQuotaHasEstimate(row) {
      var totalCredit = usageModelQuotaNum(row && row.estimateQuota);
      var totalTokens = usageModelQuotaNum(row && row.estimateQuotaTokens);
      return (totalCredit !== null && totalCredit > 0) || (totalTokens !== null && totalTokens > 0);
    }
    // 悬浮额度条数据：每条各自给出剩余百分比与剩余 token、剩余积分，缺估值给 null，渲染成短横线 -。
    // 「免费额度」条只在当前就是免费模型、且免费额度还没结束时显示：
    // 付费模型（含 creditUsing 与付费配对行）或免费已耗尽（0%、6004 限额、转积分）都隐藏该条。
    function usageQuotaTableData(row) {
      if (!row) return null;
      function num(value) { return usageModelQuotaNum(value); }
      function remainOf(total, percent) {
        if (total === null || percent === null) return null;
        var pct = Math.max(0, Math.min(100, Number(percent)));
        return Math.round(total * pct / 100 * 100) / 100;
      }
      function sum(a, b) {
        if (a === null && b === null) return null;
        return Math.round(((a !== null ? a : 0) + (b !== null ? b : 0)) * 100) / 100;
      }
      var hasFree = row.hasFreeQuota !== undefined ? !!row.hasFreeQuota : !!(row.free || row.freeId || row.paidCounterpart || row.freePairId);
      var freeTokens = num(row.freeTotalTokens !== undefined ? row.freeTotalTokens : (row.free ? row.estimateQuotaTokens : null));
      var freePct = num(row.freeRemainPct !== undefined ? row.freeRemainPct : (row.free ? (row.percent !== null && row.percent !== undefined ? row.percent : row.estimatePercent) : null));
      var creditTotal = num(row.creditTotalForTip !== undefined ? row.creditTotalForTip : row.estimateQuota);
      var creditTokens = num(row.creditTokensForTip !== undefined ? row.creditTokensForTip : row.estimateQuotaTokens);
      var creditPct = num(row.creditPctForTip !== undefined ? row.creditPctForTip : (row.estimatePercent !== null && row.estimatePercent !== undefined ? row.estimatePercent : row.percent));
      // 免费额度不花积分：积分列的总额与剩余就等于积分额度的总额与剩余，
      // 积分估值缺失时必须是 null，不能被免费档的 0 积分兜底成 0。
      // 「免费额度」这一行只在当前就是免费模型、且免费额度还没结束时显示：
      // 付费模型（含 creditUsing 与付费配对行）或免费已耗尽（0%、6004 限额、转积分）都隐藏该行。
      var freeEnded = !!(row.creditUsing || row.exhausted
        || (freePct !== null && freePct <= 0)
        || (row.limitReason === 6004 && row.limitResetAt > 0));
      var showFree = !!(row.free && !freeEnded);
      return {
        total: { token: sum(freeTokens, creditTokens), credit: creditTotal },
        free: { token: freeTokens, credit: hasFree ? 0 : null },
        credit: { token: creditTokens, credit: creditTotal },
        remain: {
          token: sum(remainOf(freeTokens, freePct), remainOf(creditTokens, creditPct)),
          credit: remainOf(creditTotal, creditPct),
        },
        showFree: showFree,
        bars: {
          free: { percent: freePct, remainToken: remainOf(freeTokens, freePct), remainCredit: hasFree ? 0 : null },
          credit: { percent: creditPct, remainToken: remainOf(creditTokens, creditPct), remainCredit: remainOf(creditTotal, creditPct) },
        },
      };
    }
    // 只要实际会渲染的额度条里有任一档真实估值（免费档积分恒为 0 不算）就值得弹额度条，缺的格子写 -。
    // 免费条被隐藏时不能再用免费档估值判定，否则只剩一条全是短横线的积分条。
    function usageQuotaTableUsable(data) {
      if (!data || !data.bars || !data.credit) return false;
      var bars = [];
      if (data.showFree !== false && data.bars.free) bars.push(data.bars.free);
      bars.push(data.bars.credit);
      for (var i = 0; i < bars.length; i++) {
        var bar = bars[i];
        if (!bar) continue;
        if (bar.percent !== null && bar.percent !== undefined) return true;
        if (bar.remainToken !== null && bar.remainToken !== undefined) return true;
        if (bar.remainCredit !== null && bar.remainCredit !== undefined) return true;
      }
      return false;
    }
    function usageQuotaConvertParts(row, percent) {
      var total = usageModelQuotaNum(row && row.estimateQuota);
      // 免费模型账单 credit=0 时额度估值也是 0：照常弹浮层显示「剩余约 0 积分 + token 估算」，
      // 不再因为总额度为 0 把整个换算吞掉。剩余 0% 时按 0 换算，不拿总额度冒充剩余。
      if (total === null || percent === null) return null;
      // 免费行只有积分 0 而没有 token 额度时不算有估算，不弹「0 积分 + 未知」，交由行内提示说明。
      if (row && row.free && !usageQuotaHasEstimate(row)) return null;
      var safePercent = Math.max(0, Math.min(100, percent));
      var credit = total * safePercent / 100;
      var creditText = wbsTranslateString('剩余约 {n} 积分', WBS_LANGUAGE)
        .replace('{n}', fmtCredits(Math.round(credit * 100) / 100));
      var totalTokens = usageModelQuotaNum(row && row.estimateQuotaTokens);
      if (totalTokens === null || !(totalTokens > 0)) {
        // 缺 token 额度时明确显示未知，不编数字，也让悬浮浮层始终同时给出两个数。
        return { credit: creditText, token: wbsTranslateString('未知', WBS_LANGUAGE) };
      }
      return {
        credit: creditText,
        token: wbsTranslateString('约 {m} token', WBS_LANGUAGE)
          .replace('{m}', formatUsageTokens(totalTokens * safePercent / 100)),
      };
    }
    // 额度行三种数据来源，优先级固定：官方百分比、正在生效的限流、按用量反推的额度。
    // 反推值和官方值同一套说法，只给剩余百分比或额度已耗尽；没有数据的模型
    // 直接说明要等一次用量限制后才能反推，不编百分比。
    // 重置时间只读官方数据，与账号页模型限制浮层同源：6004 限流的解封时刻优先，
    // 其次免费额度进度接口下发的刷新时刻。行结构与右上角标题行共用这一个算法。
    function usageQuotaResetTextForRow(row, now) {
      if (!row) return '';
      // 6004 额度耗尽限流生效就显示到官方重置时刻的倒计时，限流解除立刻消失。
      // 不再拿官方百分比或自己反推的剩余额度挡住官方重置时间，也不按 24 小时周期
      // 自己推算重置时刻：付费模型撞到 6004 时反推估值可能还有剩余，但以官方为准。
      if (row.limitReason === 6004 && row.limitResetAt > now) {
        return usageQuotaResetText({ resetAt: row.limitResetAt }, now);
      }
      // 免费额度行的 resetAt 来自官方额度进度接口（/v2/chat/rate-limit/progress 的
      // reset_at），与剩余百分比同源，是官方给的刷新时刻。没有 6004 时也在标题
      // 右上角显示到官方刷新时刻的倒计时，与账号页模型限制浮层同源、同样实时。
      // 只认免费行的官方 resetAt：自己按 24 小时反推的 estimateResetAt 一律不显示。
      if (row.free && row.resetAt > now) {
        return usageQuotaResetText({ resetAt: row.resetAt }, now);
      }
      // 花积分（付费配对行或 creditUsing 行）后额度卡只讲积分额度：免费额度已耗尽/不再使用，
      // 不再把免费额度的刷新倒计时挂在积分额度行上，避免误以为是积分额度重置时刻。
      return '';
    }
    // 额度行的模型标识与模型选择同源：当前行优先用官方模型身份（id/名称/选项），
    // 图标仍走 usageModelRowInfo（与下拉列表、小窗模型触发器同一个函数），
    // 这样图标样式与模型名在额度卡里和上面选择器完全一致。
    function usageModelQuotaModelHtml(row) {
      var modelId = String(row && (row.id || row.freeId) || '');
      var modelName = String(row && row.name || modelId);
      var option = null;
      try {
        if (row && row.isCurrent && typeof conversationUsage !== 'undefined' && conversationUsage.modelOfficial) {
          var official = conversationUsage.modelOfficial;
          if (official.modelId) modelId = String(official.modelId);
          if (official.modelName) modelName = String(official.modelName);
          var options = official.modelOptions || [];
          for (var i = 0; i < options.length; i++) {
            if (options[i] && String(options[i].id) === modelId) { option = options[i].option || options[i]; break; }
          }
        }
      } catch (_) {}
      var iconHtml = '';
      try {
        if (typeof usageModelRowInfo === 'function') {
          var info = usageModelRowInfo({ modelId: modelId, modelName: modelName, option: option });
          if (info && info.icon) iconHtml = info.icon;
        }
      } catch (_) {}
      if (!iconHtml && !modelName) return '';
      return '<span class="wbs-model-quota-model">' +
        (iconHtml ? '<span class="wbs-session-usage-model-glyph" aria-hidden="true">' + iconHtml + '</span>' : '') +
        (modelName ? '<span class="wbs-model-quota-name">' + esc(modelName) + '</span>' : '') +
        '</span>';
    }
    function usageModelQuotaRowHtml(row, now, rowClass, convert, options) {
      var limited = row.limitResetAt > now;
      var quotaExhaustedLimit = limited && row.limitReason === 6004;
      var barPercent = row.percent;
      var exhausted = row.exhausted;
      var valueText = '';
      var resetText = usageQuotaResetTextForRow(row, now);
      // 免费额度用完后还能切付费配对模型花积分：免费口径只提示免费额度耗尽并引导花积分，
      // 只有积分额度也耗尽（creditPercent 为 0 或付费模型撞到 6004）才显示整体额度已耗尽。
      var freeCanSpendCredit = !!(row.free && row.paidId && !row.creditUsing && (row.creditPercent === null || row.creditPercent > 0));
      var freeExhaustedWithCredit = false;
      if (row.percent !== null && !quotaExhaustedLimit) {
        if (row.exhausted) {
          freeExhaustedWithCredit = freeCanSpendCredit;
          valueText = freeExhaustedWithCredit
            ? wbsTranslateString('免费额度耗尽', WBS_LANGUAGE)
            : wbsTranslateString('额度已耗尽', WBS_LANGUAGE);
        } else {
          valueText = wbsTranslateString('剩余 {n}%', WBS_LANGUAGE).replace('{n}', row.percent);
        }
      } else if (limited) {
        if (row.limitReason === 6000) {
          valueText = wbsTranslateString('请求受限', WBS_LANGUAGE);
        } else {
          barPercent = 0;
          freeExhaustedWithCredit = freeCanSpendCredit;
          valueText = freeExhaustedWithCredit
            ? wbsTranslateString('免费额度耗尽', WBS_LANGUAGE)
            : wbsTranslateString('额度已耗尽', WBS_LANGUAGE);
        }
      } else if (row.estimatePercent !== null) {
        barPercent = row.estimatePercent;
        exhausted = row.estimatePercent <= 0;
        if (exhausted) {
          freeExhaustedWithCredit = freeCanSpendCredit;
          valueText = freeExhaustedWithCredit
            ? wbsTranslateString('免费额度耗尽', WBS_LANGUAGE)
            : wbsTranslateString('额度已耗尽', WBS_LANGUAGE);
        } else {
          valueText = wbsTranslateString('剩余 {n}%', WBS_LANGUAGE).replace('{n}', row.estimatePercent);
        }
      }
      // 每个免费额度都应该有估算：估算看 token 或积分总额度任一为正（免费模型积分恒为 0，主要看 token）。
      // 只有还没用尽、也没在限流的免费行缺少估算时才显示「使用一天后达到限额再估算」；
      // 免费额度用尽后已回溯估算，一律不再显示一天提示，直接显示免费额度耗尽 / 额度已耗尽。
      var freeQuotaOut = !!(row.exhausted || quotaExhaustedLimit || (row.estimatePercent !== null && row.estimatePercent <= 0 && row.percent === null));
      var freeNeedsEstimateHint = !!(row.free && !row.creditUsing && !freeQuotaOut && !limited && !usageQuotaHasEstimate(row));
      if (freeNeedsEstimateHint) {
        convert = null;
        valueText = '';
        barPercent = null;
      }
      var level = '';
      // 只有官方额度耗尽或 6004 额度耗尽限流才套红；6000 只是请求受限，不是没额度。
      if (exhausted || quotaExhaustedLimit) {
        level = ' is-exhausted';
      } else if (barPercent !== null) {
        // 与模型下拉额度灯同一套阈值：高于 50% 绿，10%–50% 黄，低于 10% 红。
        if (barPercent < 10) level = ' is-crit';
        else if (barPercent <= 50) level = ' is-low';
      }
      if (rowClass) level += ' ' + rowClass;
      // 换算结果不再挂原生 title：悬浮整行改用与账号页「积分明细」同一套浮层，
      // 原生提示框在深色主题下是系统白底黑字，和面板其它浮层不是一个语言。
      // 积分与 token 各存一个属性，悬浮名称、数值、进度条或重置时间都能读到。
      var convertAttr = '';
      if (convert && convert.credit) {
        convertAttr = ' data-wbs-quota-credit="' + escAttr(convert.credit) + '"';
        if (convert.token) convertAttr += ' data-wbs-quota-token="' + escAttr(convert.token) + '"';
      }
      // 角标与悬浮免费条共用同一个「免费额度还在」口径：模型列表去掉了免费标签，
      // 这里也必须同步收掉，不再出现上面已无免费额度、下面还挂着绿色免费角标。
      var quotaData = usageQuotaTableData(row);
      var showFreeBadge = !!(quotaData && quotaData.showFree);
      var tableData = freeNeedsEstimateHint ? null : quotaData;
      if (usageQuotaTableUsable(tableData)) convertAttr += ' data-wbs-quota-detail="' + escAttr(JSON.stringify(tableData)) + '"';
      // 两行左右配对：第一行「模型图标与模型名(左) + 免费角标 + 状态(右)」，
      // 第二行「进度条或引导提示(左) + 重置倒计时(右)」，左右各自贴边、成对排布。
      var modelHtml = usageModelQuotaModelHtml(row);
      var hintText = '';
      if (freeExhaustedWithCredit) {
        hintText = wbsTranslateString('使用积分换取额度', WBS_LANGUAGE);
      } else if (freeNeedsEstimateHint || !valueText) {
        // 免费行无估算、或付费/积分行既无百分比也无反推估值时，统一提示一天后估算。
        hintText = wbsTranslateString('该模型额度需使用一天后达到限额后估算', WBS_LANGUAGE);
      }
      var resetHtml = resetText ? '<span class="wbs-model-quota-reset">' + esc(resetText) + '</span>' : '';
      var footHtml = '';
      if (hintText) {
        footHtml = '<div class="wbs-model-quota-line wbs-model-quota-hint"><span>' + esc(hintText) + '</span>' + resetHtml + '</div>';
      } else if (barPercent !== null || resetHtml) {
        footHtml = '<div class="wbs-model-quota-line wbs-model-quota-foot">' +
          (barPercent !== null && barPercent > 0 ? '<span class="wbs-model-quota-track"><i style="width:' + barPercent + '%"></i></span>' : '<span class="wbs-model-quota-spacer"></span>') +
          resetHtml + '</div>';
      }
      return '<div class="wbs-model-quota-row' + level + '"' + convertAttr + '>' +
        '<div class="wbs-model-quota-line">' +
        modelHtml +
        (showFreeBadge ? '<span class="wbs-model-quota-badge">' + esc(wbsTranslateString('免费额度', WBS_LANGUAGE)) + '</span>' : '') +
        (valueText ? '<span class="wbs-model-quota-tail"><b class="wbs-model-quota-value">' + esc(valueText) + '</b></span>' : '') +
        '</div>' + footHtml +
        '</div>';
    }
    // 小窗额度只放当前模型这一行：其他模型的额度在下拉里用灯和行内读数看，
    // 浮层再铺一遍只会把浮层顶高。模型 id 各版本写法不一（带 -free、带版本后缀、有别名），
    // 匹配时只比字母数字，和守护进程归一账单的方式保持一致。
    function usagePopoverQuotaKey(value) {
      return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }
    function usagePopoverQuotaRows(official, now) {
      var rows = [];
      try { rows = usageModelQuotaRows(); } catch (_) { rows = []; }
      if (!rows.length) return [];
      var currentKeys = [];
      var idKey = '';
      if (official) {
        idKey = usagePopoverQuotaKey(official.modelId);
        currentKeys.push(idKey);
        currentKeys.push(usagePopoverQuotaKey(official.modelName));
      }
      currentKeys = currentKeys.filter(function (key) { return !!key; });
      if (!currentKeys.length) return [];
      var hasKey = function (value) {
        var key = usagePopoverQuotaKey(value);
        return !!key && currentKeys.indexOf(key) !== -1;
      };
      var i;
      // 先用模型 id 精确命中：免费行与付费配对行同名，免费行 id 归一后又会和
      // 模型显示名撞键，所以模型 id 必须优先于显示名，当前用付费模型时才能命中付费行。
      for (i = 0; i < rows.length; i++) {
        if (idKey && usagePopoverQuotaKey(rows[i].id) === idKey) {
          rows[i].isCurrent = true;
          return [rows[i]];
        }
      }
      for (i = 0; i < rows.length; i++) {
        if (idKey && rows[i].freeId && usagePopoverQuotaKey(rows[i].freeId) === idKey) {
          rows[i].isCurrent = true;
          return [rows[i]];
        }
      }
      for (i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (!idKey || !row.paidId || usagePopoverQuotaKey(row.paidId) !== idKey) continue;
        // 目录里没有独立付费行时，用免费行配对的积分额度顶一行。
        if (row.creditPercent !== null || row.creditQuota !== null) {
          var creditRow = {};
          for (var k in row) creditRow[k] = row[k];
          creditRow.free = false;
          creditRow.percent = null;
          creditRow.resetAt = 0;
          creditRow.exhausted = false;
          creditRow.limitResetAt = 0;
          creditRow.limitReason = 0;
          creditRow.estimatePercent = row.creditPercent;
          creditRow.estimateQuota = row.creditQuota;
          creditRow.estimateQuotaTokens = row.creditQuotaTokens;
          creditRow.estimateResetAt = 0;
          creditRow.freeResetAt = row.freeResetAt || row.resetAt || 0;
          creditRow.freePairId = row.freeId || '';
          creditRow.isCurrent = true;
          return [creditRow];
        }
        // 小窗只放当前模型这一行；还没反推过额度的也照样列出，由行内提示说明原因。
        row.isCurrent = true;
        return [row];
      }
      for (i = 0; i < rows.length; i++) {
        if (hasKey(rows[i].id) || (rows[i].freeId && hasKey(rows[i].freeId))) {
          rows[i].isCurrent = true;
          return [rows[i]];
        }
      }
      return [];
    }
    function renderUsagePopoverQuota(official) {
      var popover = conversationUsage.popover;
      if (!popover) return;
      var section = popover.querySelector('.wbs-session-usage-quota');
      if (!section) return;
      var now = Date.now();
      var officialNow = official || conversationUsage.modelOfficial;
      // 当前模型换了（含宿主侧切到积分档）就绕开节流立刻取一次；否则走节流取数。
      var quotaOfficialKey = officialNow ? String(officialNow.modelId || '') : '';
      var modelChanged = conversationUsage.quotaOfficialKey !== quotaOfficialKey;
      conversationUsage.quotaOfficialKey = quotaOfficialKey;
      try { usageModelQuotaRefresh(modelChanged); } catch (_) {}
      var rows = [];
      try { rows = usagePopoverQuotaRows(officialNow, now); } catch (_) { rows = []; }
      if (!rows.length) {
        // 整张表读不到时才退到宿主 freeQuota 顶当前模型一行。
        var snapshot = null;
        try { snapshot = usageModelQuotaSnapshot(); } catch (_) { snapshot = null; }
        if (snapshot) {
          var snapshotCreditUsing = snapshot.quota.creditUsing === true;
          rows = [{
            name: snapshot.modelName,
            free: !snapshotCreditUsing,
            creditUsing: snapshotCreditUsing,
            percent: snapshotCreditUsing ? null : snapshot.quota.percent,
            resetAt: snapshot.quota.resetAt,
            freeResetAt: snapshot.quota.resetAt,
            exhausted: snapshotCreditUsing ? false : snapshot.quota.exhausted,
            limitResetAt: 0,
            limitReason: 0,
            estimatePercent: null,
            estimateResetAt: 0,
          }];
        }
      }
      if (!rows.length && officialNow) {
        // 目录里没有这个模型的额度记录：仍给当前模型一行，由行内提示说明还没反推。
        var currentName = String(officialNow.modelName || officialNow.modelId || '');
        if (currentName) {
          rows = [{
            name: currentName,
            free: false,
            percent: null,
            resetAt: 0,
            exhausted: false,
            limitResetAt: 0,
            limitReason: 0,
            estimatePercent: null,
            estimateResetAt: 0,
            isCurrent: true,
          }];
        }
      }
      conversationUsage.quotaHasRows = rows.length > 0;
      var body = section.querySelector('.wbs-session-usage-quota-body');
      var headReset = section.querySelector('.wbs-session-usage-quota-reset');
      if (!rows.length) {
        section.hidden = !conversationUsage.configuring;
        if (body) body.textContent = '';
        if (headReset) {
          headReset.textContent = '';
          headReset.hidden = true;
        }
        if (conversationUsage.quotaTipRow) hideUsageQuotaTip();
        return;
      }
      section.hidden = wbsUsagePlacement('quota') === 'off' && !conversationUsage.configuring;
      // 重置倒计时进第二行右侧配对，不再单独吊在卡片右上角造成割裂。
      if (headReset) {
        headReset.textContent = '';
        headReset.hidden = true;
      }
      if (body) {
        body.innerHTML = rows.map(function (row) {
          // 换算用的剩余百分比与实际进度条同源：官方百分比优先，其次反推百分比。
          var percent = row.percent !== null ? row.percent : (row.estimatePercent !== null ? row.estimatePercent : null);
          var convert = usageQuotaConvertParts(row, percent);
          return usageModelQuotaRowHtml(row, now, row.isCurrent ? 'is-current' : '', convert);
        }).join('');
        // 行被重绘后旧锚点已脱离文档：按指针当前位置重新命中一次，
        // 还在行上就改挂新行，已经移开就收，提示不会悬在原地。
        if (conversationUsage.quotaTipRow || conversationUsage.quotaPointer) syncUsageQuotaTip();
      }
    }
    // 小窗额度行的悬浮浮层：与账号页「积分明细」用同一套类名与结构
    // （.wbs-status-popover + .wbs-daily-popover-head + .wbs-credit-tip-value + .wbs-daily-manual），
    // 同样挂在 body 上才拿得到宿主主题变量，样式由同一组规则给，不另起一套。
    function usageQuotaTipNode() {
      var tip = conversationUsage.quotaTip;
      if (tip && tip.isConnected) return tip;
      var stale = document.querySelector('#wbs-usage-quota-tip');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      tip = el('div', 'wbs-status-popover wbs-daily-popover is-credit is-passive');
      tip.id = 'wbs-usage-quota-tip';
      tip.setAttribute('role', 'tooltip');
      tip.hidden = true;
      mountPersistentOverlay(tip);
      conversationUsage.quotaTip = tip;
      return tip;
    }
    // 悬浮浮层改成两条额度条：免费额度、积分额度，下方分别显示各自剩余多少 token 与积分。
    // 积分数值配我们独有的四芒星积分图标 CREDIT_ICON，缺估算写短横线 -，不编数字；
    // 非免费模型或免费额度已结束时不渲染免费额度条；不铺任何选中高亮背景。
    function usageQuotaTipBarsHtml(data) {
      if (!data || !data.bars || !data.bars.free || !data.bars.credit) return '';
      function pctText(value) {
        return value === null || value === undefined || !isFinite(Number(value)) ? '-' : Math.round(Number(value)) + '%';
      }
      function barWidth(value) {
        if (value === null || value === undefined || !isFinite(Number(value))) return 0;
        return Math.max(0, Math.min(100, Number(value)));
      }
      function tokenValue(value) {
        return value === null || value === undefined || !isFinite(Number(value))
          ? '<span class="wbs-quota-tip-value is-unknown">-</span>'
          : '<span class="wbs-quota-tip-value"><span>token</span><b>' + esc(formatUsageTokens(Math.round(Number(value)))) + '</b></span>';
      }
      function creditValue(value) {
        if (value === null || value === undefined || !isFinite(Number(value))) return '<span class="wbs-quota-tip-credit is-unknown">-</span>';
        return '<span class="wbs-quota-tip-credit">' + CREDIT_ICON + '<b>' + esc(fmtCredits(Math.round(Number(value) * 100) / 100)) + '</b></span>';
      }
      function bar(key, label, item) {
        var cls = 'wbs-quota-tip-bar' + (item.percent !== null && item.percent !== undefined && item.percent <= 0 ? ' is-exhausted' : '');
        return '<div class="' + cls + '" data-bar="' + key + '">' +
          '<div class="wbs-quota-tip-bar-head"><span>' + esc(wbsTranslateString(label, WBS_LANGUAGE)) + '</span><b>' + esc(pctText(item.percent)) + '</b></div>' +
          '<div class="wbs-quota-tip-track"><i style="width:' + barWidth(item.percent) + '%"></i></div>' +
          '<div class="wbs-quota-tip-values">' + tokenValue(item.remainToken) + creditValue(item.remainCredit) + '</div>' +
          '</div>';
      }
      return '<div class="wbs-quota-tip-bars">' +
        (data.showFree !== false ? bar('free', '免费额度', data.bars.free) : '') +
        bar('credit', '积分额度', data.bars.credit) +
        '</div>';
    }
    function usageQuotaTipHtml(row) {
      var raw = row && row.getAttribute ? row.getAttribute('data-wbs-quota-detail') || '' : '';
      if (!raw) return '';
      var data = null;
      try { data = JSON.parse(raw); } catch (_) { data = null; }
      return data ? usageQuotaTipBarsHtml(data) : '';
    }
    // 定位与上下文明细网格同一套口径：贴小窗左右外侧，放不下才上下，最后夹回视口。
    // 纵向优先对齐悬浮的额度行；浮层展示在窗外，不盖住小窗本身。
    function positionUsageQuotaTip(tip, row) {
      var host = conversationUsage.popover || row;
      var rect = host && host.getBoundingClientRect ? host.getBoundingClientRect() : null;
      if (!rect) return;
      var tipRect = tip.getBoundingClientRect();
      var anchor = row && row.getBoundingClientRect ? row.getBoundingClientRect() : rect;
      var placed = placeFloatNearRect(rect, anchor, tipRect.width, tipRect.height);
      tip.style.left = placed.left + 'px';
      tip.style.top = placed.top + 'px';
    }
    function hideUsageQuotaTip() {
      conversationUsage.quotaTipRow = null;
      var tip = conversationUsage.quotaTip;
      if (tip) tip.hidden = true;
    }
    // 指针是否还在额度行上：按命中测试判定，不依赖 :hover 与事件冒泡。
    // 浮层是 passive（指针穿透），命中测试会自动跳过它，落在下方的真实节点上。
    function usageQuotaRowAtPointer() {
      var point = conversationUsage.quotaPointer;
      if (!point) return null;
      var hit = document.elementFromPoint(point.x, point.y);
      return hit && hit.closest ? hit.closest('.wbs-model-quota-row') : null;
    }
    function syncUsageQuotaTip() {
      var row = usageQuotaRowAtPointer();
      if (row) showUsageQuotaTip(row);
      else hideUsageQuotaTip();
    }
    function showUsageQuotaTip(row) {
      // 设置模式与占用网格一致：拖模块、置灰、换样式期间不再弹额度浮层，
      // 所有显示路径（mouseover / mousemove / 重绘）都汇聚到这里，一处门禁即可。
      if (conversationUsage.configuring) return;
      if (!row || conversationUsage.quotaTipRow === row) return;
      var html = usageQuotaTipHtml(row);
      // 没有换算就没有可展示的数：直接收起，不弹一个空壳。
      if (!html) { hideUsageQuotaTip(); return; }
      var tip = usageQuotaTipNode();
      tip.innerHTML = html;
      tip.hidden = false;
      conversationUsage.quotaTipRow = row;
      positionUsageQuotaTip(tip, row);
    }

