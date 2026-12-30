'use strict';

// 构建脚本的 Git Bash 定位：显式路径、安装目录、PATH 推导与 WSL 排除。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { findGitBash, isWslBash } = require('../../../tools/build/git-bash.js');

test('findGitBash 优先显式路径、安装目录与 git 推导，并排除 WSL', () => {
  const env = {
    GIT_BASH_PATH: 'E:\\PortableGit\\bin\\bash.exe', ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)', PATH: 'C:\\Windows\\System32;C:\\Windows',
  };
  const portable = 'E:\\PortableGit\\bin\\bash.exe';
  assert.equal(findGitBash({ env, exists: (p) => p.toLowerCase() === portable.toLowerCase(), whereGit: () => [] }), path.resolve(portable));
  const common = 'C:\\Program Files\\Git\\bin\\bash.exe';
  assert.equal(findGitBash({ env: { ProgramFiles: 'C:\\Program Files' }, exists: (p) => p.toLowerCase() === common.toLowerCase(), whereGit: () => [] }), path.resolve(common));
  const fromGit = 'D:\\Tools\\Git\\bin\\bash.exe';
  assert.equal(findGitBash({ env: { PATH: 'C:\\Windows\\System32' }, exists: (p) => p.toLowerCase() === path.resolve(fromGit).toLowerCase(), whereGit: () => ['D:\\Tools\\Git\\cmd\\git.exe'] }), path.resolve(fromGit));
  assert.equal(findGitBash({ env: { PATH: 'C:\\Windows\\System32' }, exists: () => true, whereGit: () => ['C:\\Windows\\System32\\bash.exe'] }), '', '不能选到 WSL bash');
  assert.ok(isWslBash('C:\\Windows\\System32\\bash.exe') && !isWslBash('C:\\Program Files\\Git\\bin\\bash.exe'));
  const gitExe = path.resolve('fake-git-root', 'cmd', 'git.exe');
  const bashExe = path.resolve('fake-git-root', 'bin', 'bash.exe');
  const exists = (candidate) => [gitExe, bashExe].includes(path.resolve(candidate));
  assert.equal(findGitBash({ env: { PATH: path.dirname(gitExe) }, exists, whereGit: () => [] }), bashExe);
});
