import { describe, expect, it } from "vitest";
import { isReadOnlyPlanShellCommand } from "./permission-bridge.js";

describe("isReadOnlyPlanShellCommand", () => {
  it("allows valid read-only inspection commands", () => {
    const allowed = [
      "git status",
      "git -C /repo status",
      'git -C "/my repo" status',
      "git --no-pager diff HEAD~1",
      "git -P log --oneline -n 10",
      "git diff HEAD~1",
      "git diff --stat",
      "git log --oneline -n 10",
      "git show HEAD",
      "git branch",
      "git branch --list",
      "git branch -a",
      "git rev-parse HEAD",
      "git grep foo",
      "rg foo src",
      "rg -n --glob '*.ts' pattern src",
      "ls -la",
      "cat README.md",
      "find src -name '*.ts'",
      "fd '*.ts' src",
      "pwd",
    ];

    for (const cmd of allowed) {
      expect(isReadOnlyPlanShellCommand(cmd), `expected allowed: ${cmd}`).toBe(true);
    }
  });

  it("rejects git config injection, external execution, file output, and repo override escapes", () => {
    const blocked = [
      "git -c diff.external=/bin/sh diff",
      "git -c core.fsmonitor=/bin/sh status",
      "git -cdiff.external=/bin/sh diff",
      "git -C /repo -c core.pager=/bin/sh log",
      "git --config-env=diff.external=ENV diff",
      "git --config-env diff.external=ENV diff",
      "git --exec-path=/tmp status",
      "git --exec-path /tmp status",
      "git --upload-pack=/bin/sh status",
      "git --upload-pack /bin/sh status",
      "git diff --ext-diff",
      "git show --textconv HEAD",
      "git diff --output=pwned.txt",
      "git diff --output pwned.txt",
      "git log --output=pwned.txt",
      "git --git-dir=/tmp/evil status",
      "git --git-dir /tmp/evil status",
      "git --work-tree=/tmp/evil status",
      "git --work-tree /tmp/evil status",
      'git "-c" diff.external=/bin/sh diff',
      "git '-c' diff.external=/bin/sh diff",
      'git -""c diff.external=/bin/sh diff',
      "git diff '--output=pwned.txt'",
      'git diff "--ext-diff"',
      'git show "--textconv" HEAD',
      "git -C",
      "git -C -c diff.external=/bin/sh status",
      'git -C "" status',
      "git --namespace diff checkout main",
      "git branch -c new-branch",
      "git branch -D main",
      "git branch -Df main",
      "git branch --set-upstream-to=origin/main",
      "git branch new-branch",
      "/usr/bin/git -c diff.external=/bin/sh diff",
    ];

    for (const cmd of blocked) {
      expect(isReadOnlyPlanShellCommand(cmd), `expected blocked: ${cmd}`).toBe(false);
    }
  });

  it("rejects rg preprocessor execution flags (unquoted and quoted)", () => {
    const blocked = [
      "rg --pre=/bin/sh foo",
      "rg --pre /bin/sh foo",
      "rg --pre-glob=*.pdf foo",
      "rg --pre-glob *.pdf foo",
      'rg "--pre=/bin/sh" foo',
      "rg '--pre' /bin/sh foo",
      'rg --"pre"=/bin/sh foo',
      'rg "--pre-glob=*.pdf" foo',
      "/usr/bin/rg --pre=/bin/sh foo",
    ];

    for (const cmd of blocked) {
      expect(isReadOnlyPlanShellCommand(cmd), `expected blocked: ${cmd}`).toBe(false);
    }
  });

  it("rejects find/fd mutating or exec flags, shell metacharacters, and unbalanced quotes", () => {
    const blocked = [
      "find . -exec sh -c id \\;",
      "find . -exec id +",
      'find . "-exec" id +',
      "find . -delete",
      'find . "-delete"',
      "fd . -x rm",
      "fd . --exec rm",
      "fd . --exec-batch=rm",
      "echo pwn > out.txt",
      "git status && rm -rf /tmp/x",
      "git status | cat",
      "git status $(id)",
      "git status `id`",
      'git "status',
      "   ",
      "",
    ];

    for (const cmd of blocked) {
      expect(isReadOnlyPlanShellCommand(cmd), `expected blocked: ${cmd}`).toBe(false);
    }
  });
});
