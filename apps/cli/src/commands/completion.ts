import type { Command, Option } from "commander";
import { printOut, type CliContext } from "../cli-helpers.js";

export const SUPPORTED_COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export type CompletionShell = (typeof SUPPORTED_COMPLETION_SHELLS)[number];

export interface IntrospectedOption {
  long?: string;
  short?: string;
  description: string;
  takesValue: boolean;
}

export interface IntrospectedCommand {
  name: string;
  aliases: string[];
  description: string;
  options: IntrospectedOption[];
  subcommands: IntrospectedCommand[];
  argChoices: string[];
}

function isHiddenCommand(cmd: Command): boolean {
  return Boolean((cmd as unknown as { _hidden?: boolean })._hidden);
}

function extractOptions(cmd: Command): IntrospectedOption[] {
  const seen = new Set<string>();
  const out: IntrospectedOption[] = [];

  for (const rawOpt of cmd.options as readonly Option[]) {
    if (rawOpt.hidden) continue;
    const key = `${rawOpt.long ?? ""}|${rawOpt.short ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(rawOpt.long ? { long: rawOpt.long } : {}),
      ...(rawOpt.short ? { short: rawOpt.short } : {}),
      description: rawOpt.description || "",
      takesValue: Boolean(rawOpt.required || rawOpt.optional),
    });
  }

  if (!out.some((o) => o.long === "--help")) {
    out.push({
      long: "--help",
      short: "-h",
      description: "Display help for command",
      takesValue: false,
    });
  }

  return out;
}

function extractArgChoices(cmd: Command): string[] {
  const registered = (
    cmd as unknown as {
      registeredArguments?: Array<{ argChoices?: readonly string[] }>;
    }
  ).registeredArguments;
  if (Array.isArray(registered) && registered.length > 0) {
    const firstChoices = registered[0]?.argChoices;
    if (Array.isArray(firstChoices) && firstChoices.length > 0) {
      return [...firstChoices];
    }
  }
  if (cmd.name() === "completion") {
    return [...SUPPORTED_COMPLETION_SHELLS];
  }
  return [];
}

export function introspectCommandTree(cmd: Command): IntrospectedCommand {
  const subcommands: IntrospectedCommand[] = [];
  for (const sub of cmd.commands) {
    if (isHiddenCommand(sub)) continue;
    subcommands.push(introspectCommandTree(sub));
  }
  return {
    name: cmd.name(),
    aliases: [...cmd.aliases()],
    description: cmd.description() || "",
    options: extractOptions(cmd),
    subcommands,
    argChoices: extractArgChoices(cmd),
  };
}

export function parseCompletionShell(raw: string): CompletionShell {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if ((SUPPORTED_COMPLETION_SHELLS as readonly string[]).includes(normalized)) {
    return normalized as CompletionShell;
  }
  throw new Error(
    `Unsupported shell "${raw}". Supported shells: ${SUPPORTED_COMPLETION_SHELLS.join(", ")}.`,
  );
}

interface FlatCommandNode {
  pathKey: string;
  cmd: IntrospectedCommand;
}

function flattenCommandTree(root: IntrospectedCommand): FlatCommandNode[] {
  const nodes: FlatCommandNode[] = [{ pathKey: "", cmd: root }];
  const walk = (parentPath: string, cmd: IntrospectedCommand) => {
    for (const sub of cmd.subcommands) {
      const nextPath = parentPath ? `${parentPath}:${sub.name}` : sub.name;
      nodes.push({ pathKey: nextPath, cmd: sub });
      walk(nextPath, sub);
    }
  };
  walk("", root);
  return nodes;
}

function collectValueFlags(nodes: FlatCommandNode[]): string[] {
  const flags = new Set<string>();
  for (const { cmd } of nodes) {
    for (const opt of cmd.options) {
      if (!opt.takesValue) continue;
      if (opt.long) flags.add(opt.long);
      if (opt.short) flags.add(opt.short);
    }
  }
  return [...flags].sort();
}

function collectOptionTokens(options: IntrospectedOption[]): string[] {
  const tokens: string[] = [];
  for (const opt of options) {
    if (opt.long) tokens.push(opt.long);
    if (opt.short) tokens.push(opt.short);
  }
  return tokens;
}

function uniqueSorted(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

function escapeSingleQuotes(text: string): string {
  return text.replace(/'/g, `'\\''`);
}

function escapeZshDescribe(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, `'\\''`)
    .replace(/:/g, "\\:")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function escapeFishString(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

export function generateBashCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const nodes = flattenCommandTree(tree);
  const globalFlags = collectOptionTokens(tree.options);
  const valueFlags = collectValueFlags(nodes);

  const lines: string[] = [
    `# ${bin} bash completion (auto-generated from live CLI command tree)`,
    "#",
    "# Load in current shell:",
    `#   source <(${bin} completion bash)`,
    "#",
    "# Persist across sessions (~/.bashrc):",
    `#   echo 'eval "$(${bin} completion bash)"' >> ~/.bashrc`,
    "",
    `_${bin}_completions() {`,
    "  local cur prev i word cmd_path next_path",
    `  cur="\${COMP_WORDS[COMP_CWORD]}"`,
    `  prev=""`,
    `  if [ "\${COMP_CWORD}" -gt 0 ]; then`,
    `    prev="\${COMP_WORDS[COMP_CWORD-1]}"`,
    "  fi",
    `  cmd_path=""`,
    "  local skip_next=0",
    `  for ((i = 1; i < COMP_CWORD; i++)); do`,
    `    word="\${COMP_WORDS[i]}"`,
    "    if [ \"$skip_next\" -eq 1 ]; then",
    "      skip_next=0",
    "      continue",
    "    fi",
    "    case \"$word\" in",
  ];

  if (valueFlags.length > 0) {
    lines.push(`      ${valueFlags.join("|")})`);
    lines.push("        skip_next=1");
    lines.push("        continue");
    lines.push("        ;;");
  }
  lines.push("      -*=*)");
  lines.push("        continue");
  lines.push("        ;;");
  lines.push("      -*)");
  lines.push("        continue");
  lines.push("        ;;");
  lines.push("    esac");
  lines.push(`    next_path=""`);
  lines.push('    case "${cmd_path}::${word}" in');

  for (const { pathKey, cmd } of nodes) {
    for (const sub of cmd.subcommands) {
      const target = pathKey ? `${pathKey}:${sub.name}` : sub.name;
      const names = [sub.name, ...sub.aliases];
      const pattern = names.map((n) => `"${pathKey}::${n}"`).join("|");
      lines.push(`      ${pattern}) next_path="${target}" ;;`);
    }
  }

  lines.push("    esac");
  lines.push('    if [ -n "$next_path" ]; then');
  lines.push('      cmd_path="$next_path"');
  lines.push("    fi");
  lines.push("  done");
  lines.push("");
  lines.push('  local subcmds=""');
  lines.push('  local opts=""');
  lines.push('  local choices=""');
  lines.push('  case "$cmd_path" in');

  for (const { pathKey, cmd } of nodes) {
    const subWords = uniqueSorted(
      cmd.subcommands.flatMap((s) => [s.name, ...s.aliases]),
    ).join(" ");
    const cmdFlags = uniqueSorted([...collectOptionTokens(cmd.options), ...globalFlags]).join(" ");
    const argChoices = uniqueSorted(cmd.argChoices).join(" ");
    lines.push(`    "${pathKey}")`);
    if (subWords) lines.push(`      subcmds="${subWords}"`);
    if (cmdFlags) lines.push(`      opts="${cmdFlags}"`);
    if (argChoices) lines.push(`      choices="${argChoices}"`);
    lines.push("      ;;");
  }

  lines.push("  esac");
  lines.push("");
  lines.push('  if [[ "$cur" == -* ]]; then');
  lines.push('    COMPREPLY=( $(compgen -W "$opts" -- "$cur") )');
  lines.push("    return 0");
  lines.push("  fi");
  lines.push('  if [ -n "$subcmds" ]; then');
  lines.push('    COMPREPLY=( $(compgen -W "$subcmds" -- "$cur") )');
  lines.push("    return 0");
  lines.push("  fi");
  lines.push('  if [ -n "$choices" ]; then');
  lines.push('    COMPREPLY=( $(compgen -W "$choices" -- "$cur") )');
  lines.push("    return 0");
  lines.push("  fi");
  lines.push('  COMPREPLY=( $(compgen -W "$opts" -- "$cur") )');
  lines.push("}");
  lines.push("");
  lines.push(`complete -o default -F _${bin}_completions ${bin}`);
  return `${lines.join("\n")}\n`;
}

export function generateZshCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const nodes = flattenCommandTree(tree);
  const valueFlags = collectValueFlags(nodes);

  const formatOptEntries = (options: IntrospectedOption[]): string[] => {
    const seen = new Set<string>();
    const entries: string[] = [];
    for (const opt of [...options, ...tree.options]) {
      const desc = escapeZshDescribe(opt.description || "Option");
      if (opt.long && !seen.has(opt.long)) {
        seen.add(opt.long);
        entries.push(`'${escapeZshDescribe(opt.long)}:${desc}'`);
      }
      if (opt.short && !seen.has(opt.short)) {
        seen.add(opt.short);
        entries.push(`'${escapeZshDescribe(opt.short)}:${desc}'`);
      }
    }
    return entries;
  };

  const lines: string[] = [
    `#compdef ${bin}`,
    `# ${bin} zsh completion (auto-generated from live CLI command tree)`,
    "#",
    "# Load in current shell:",
    `#   source <(${bin} completion zsh)`,
    "#",
    "# Persist via fpath (~/.zshrc):",
    "#   mkdir -p ~/.zsh/completions",
    `#   ${bin} completion zsh > ~/.zsh/completions/_${bin}`,
    "#   fpath=(~/.zsh/completions $fpath)",
    "#   autoload -Uz compinit && compinit",
    "",
    `_${bin}() {`,
    "  local cur word cmd_path next_path skip_next i",
    `  cur="\${words[CURRENT]}"`,
    `  cmd_path=""`,
    "  skip_next=0",
    "  for (( i = 2; i < CURRENT; i++ )); do",
    `    word="\${words[i]}"`,
    "    if (( skip_next )); then",
    "      skip_next=0",
    "      continue",
    "    fi",
    '    case "$word" in',
  ];

  if (valueFlags.length > 0) {
    lines.push(`      ${valueFlags.join("|")})`);
    lines.push("        skip_next=1");
    lines.push("        continue");
    lines.push("        ;;");
  }
  lines.push("      -*=*|-*)");
  lines.push("        continue");
  lines.push("        ;;");
  lines.push("    esac");
  lines.push('    next_path=""');
  lines.push('    case "${cmd_path}::${word}" in');

  for (const { pathKey, cmd } of nodes) {
    for (const sub of cmd.subcommands) {
      const target = pathKey ? `${pathKey}:${sub.name}` : sub.name;
      const names = [sub.name, ...sub.aliases];
      const pattern = names.map((n) => `'${escapeSingleQuotes(`${pathKey}::${n}`)}'`).join("|");
      lines.push(`      ${pattern}) next_path="${target}" ;;`);
    }
  }

  lines.push("    esac");
  lines.push('    if [[ -n "$next_path" ]]; then');
  lines.push('      cmd_path="$next_path"');
  lines.push("    fi");
  lines.push("  done");
  lines.push("");
  lines.push("  local -a subcmds opts choices");
  lines.push('  case "$cmd_path" in');

  for (const { pathKey, cmd } of nodes) {
    lines.push(`    '${escapeSingleQuotes(pathKey)}')`);
    if (cmd.subcommands.length > 0) {
      const subEntries = cmd.subcommands.flatMap((s) => {
        const desc = escapeZshDescribe(s.description || s.name);
        return [
          `'${escapeZshDescribe(s.name)}:${desc}'`,
          ...s.aliases.map((a) => `'${escapeZshDescribe(a)}:Alias for ${escapeZshDescribe(s.name)}'`),
        ];
      });
      lines.push(`      subcmds=(${subEntries.join(" ")})`);
    }
    if (cmd.argChoices.length > 0) {
      const choiceEntries = cmd.argChoices.map(
        (ch) => `'${escapeZshDescribe(ch)}:${escapeZshDescribe(ch)}'`,
      );
      lines.push(`      choices=(${choiceEntries.join(" ")})`);
    }
    const optEntries = formatOptEntries(cmd.options);
    if (optEntries.length > 0) {
      lines.push(`      opts=(${optEntries.join(" ")})`);
    }
    lines.push("      ;;");
  }

  lines.push("  esac");
  lines.push("");
  lines.push('  if [[ "$cur" == -* ]]; then');
  lines.push(`    _describe -t options '${bin} options' opts`);
  lines.push("    return 0");
  lines.push("  fi");
  lines.push("  if (( ${#subcmds[@]} > 0 )); then");
  lines.push(`    _describe -t commands '${bin} commands' subcmds`);
  lines.push("    return 0");
  lines.push("  fi");
  lines.push("  if (( ${#choices[@]} > 0 )); then");
  lines.push(`    _describe -t values '${bin} values' choices`);
  lines.push("    return 0");
  lines.push("  fi");
  lines.push(`  _describe -t options '${bin} options' opts`);
  lines.push("}");
  lines.push("");
  lines.push(`if [ "\$funcstack[1]" = "_${bin}" ]; then`);
  lines.push(`  _${bin} "$@"`);
  lines.push("else");
  lines.push(`  compdef _${bin} ${bin}`);
  lines.push("fi");
  return `${lines.join("\n")}\n`;
}

export function generateFishCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const nodes = flattenCommandTree(tree);
  const valueFlags = collectValueFlags(nodes);

  const lines: string[] = [
    `# ${bin} fish completion (auto-generated from live CLI command tree)`,
    "#",
    "# Load in current shell:",
    `#   ${bin} completion fish | source`,
    "#",
    "# Persist across sessions:",
    `#   ${bin} completion fish > ~/.config/fish/completions/${bin}.fish`,
    "",
    `complete -c ${bin} -e`,
    "",
    `function __${bin}_cmd_path`,
    "  set -l tokens (commandline -opc)",
    "  set -e tokens[1]",
    "  set -l cmd_path ''",
    "  set -l skip_next 0",
    "  for word in $tokens",
    "    if test $skip_next -eq 1",
    "      set skip_next 0",
    "      continue",
    "    end",
    "    switch $word",
  ];

  if (valueFlags.length > 0) {
    lines.push(`      case ${valueFlags.map((f) => `'${escapeFishString(f)}'`).join(" ")}`);
    lines.push("        set skip_next 1");
    lines.push("        continue");
  }
  lines.push("      case '-*'");
  lines.push("        continue");
  lines.push("    end");
  lines.push("    set -l next_path ''");
  lines.push('    switch "$cmd_path::$word"');

  for (const { pathKey, cmd } of nodes) {
    for (const sub of cmd.subcommands) {
      const target = pathKey ? `${pathKey}:${sub.name}` : sub.name;
      const names = [sub.name, ...sub.aliases];
      const cases = names.map((n) => `'${escapeFishString(`${pathKey}::${n}`)}'`).join(" ");
      lines.push(`      case ${cases}`);
      lines.push(`        set next_path '${escapeFishString(target)}'`);
    }
  }

  lines.push("    end");
  lines.push("    if test -n \"$next_path\"");
  lines.push("      set cmd_path $next_path");
  lines.push("    end");
  lines.push("  end");
  lines.push("  echo $cmd_path");
  lines.push("end");
  lines.push("");
  lines.push(`function __${bin}_using_path`);
  lines.push(`  test (__${bin}_cmd_path) = "$argv[1]"`);
  lines.push("end");
  lines.push("");

  // Global flags available at every level
  lines.push("# Global options");
  for (const opt of tree.options) {
    const parts = [`complete -c ${bin}`];
    if (opt.long) parts.push(`-l '${escapeFishString(opt.long.replace(/^--/, ""))}'`);
    if (opt.short) parts.push(`-s '${escapeFishString(opt.short.replace(/^-/, ""))}'`);
    if (opt.takesValue) parts.push("-r");
    if (opt.description) parts.push(`-d '${escapeFishString(opt.description)}'`);
    lines.push(parts.join(" "));
  }
  lines.push("");

  for (const { pathKey, cmd } of nodes) {
    const cond = `__${bin}_using_path '${escapeFishString(pathKey)}'`;
    for (const sub of cmd.subcommands) {
      const desc = escapeFishString(sub.description || sub.name);
      lines.push(
        `complete -c ${bin} -n "${cond}" -f -a '${escapeFishString(sub.name)}' -d '${desc}'`,
      );
      for (const alias of sub.aliases) {
        lines.push(
          `complete -c ${bin} -n "${cond}" -f -a '${escapeFishString(alias)}' -d 'Alias for ${escapeFishString(sub.name)}'`,
        );
      }
    }
    if (cmd.argChoices.length > 0) {
      const choices = cmd.argChoices.map((ch) => escapeFishString(ch)).join(" ");
      lines.push(`complete -c ${bin} -n "${cond}" -f -a '${choices}'`);
    }
    if (pathKey) {
      for (const opt of cmd.options) {
        if (opt.long === "--help" && opt.short === "-h") continue;
        const parts = [`complete -c ${bin} -n "${cond}"`];
        if (opt.long) parts.push(`-l '${escapeFishString(opt.long.replace(/^--/, ""))}'`);
        if (opt.short) parts.push(`-s '${escapeFishString(opt.short.replace(/^-/, ""))}'`);
        if (opt.takesValue) parts.push("-r");
        if (opt.description) parts.push(`-d '${escapeFishString(opt.description)}'`);
        lines.push(parts.join(" "));
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function generateCompletionScript(program: Command, shell: CompletionShell): string {
  const tree = introspectCommandTree(program);
  switch (shell) {
    case "bash":
      return generateBashCompletion(tree);
    case "zsh":
      return generateZshCompletion(tree);
    case "fish":
      return generateFishCompletion(tree);
  }
}

export function registerCompletionCommand(ctx: CliContext): void {
  const { program } = ctx;

  program
    .command("completion <shell>")
    .description("Generate auto-introspected shell completion script (bash | zsh | fish)")
    .option("--json", "Output machine-readable JSON", false)
    .action((rawShell: string, opts: { json?: boolean }) => {
      const g = program.opts<{ json: boolean }>();
      const asJson = Boolean(opts.json || g.json);
      const shell = parseCompletionShell(rawShell);
      const script = generateCompletionScript(program, shell);
      if (asJson) {
        printOut({ ok: true, shell, script }, true);
      } else {
        printOut(script.trimEnd(), false);
      }
    });
}
