import type { Command, Option } from "commander";
import { CliError, printOut, type CliContext } from "../cli-helpers.js";

export const SUPPORTED_COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export type CompletionShell = (typeof SUPPORTED_COMPLETION_SHELLS)[number];

export interface IntrospectedOption {
  long?: string;
  short?: string;
  description: string;
  takesValue: boolean;
  optionalValue: boolean;
  choices: string[];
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
    const argChoices = (rawOpt as unknown as { argChoices?: readonly string[] }).argChoices;
    out.push({
      ...(rawOpt.long ? { long: rawOpt.long } : {}),
      ...(rawOpt.short ? { short: rawOpt.short } : {}),
      description: rawOpt.description || "",
      takesValue: Boolean(rawOpt.required || rawOpt.optional),
      optionalValue: Boolean(rawOpt.optional),
      choices: Array.isArray(argChoices) ? [...argChoices] : [],
    });
  }

  if (!out.some((o) => o.long === "--help")) {
    out.push({
      long: "--help",
      short: "-h",
      description: "Display help for command",
      takesValue: false,
      optionalValue: false,
      choices: [],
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
  throw new CliError(
    `Unsupported shell "${raw}". Supported shells: ${SUPPORTED_COMPLETION_SHELLS.join(", ")}.`,
    { code: "CLI_USAGE_ERROR", exitCode: 2 },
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

function collectOptionTokens(options: IntrospectedOption[]): string[] {
  const tokens: string[] = [];
  for (const opt of options) {
    if (opt.long) tokens.push(opt.long);
    if (opt.short) tokens.push(opt.short);
  }
  return tokens;
}

function collectScopedValueFlags(
  nodes: FlatCommandNode[],
  rootOptions: IntrospectedOption[],
): {
  globalRequired: string[];
  globalOptional: string[];
  scopedRequired: Map<string, string[]>;
  scopedOptional: Map<string, string[]>;
  optionChoices: Array<{ pathKey: string; flag: string; choices: string[] }>;
} {
  const globalReqSet = new Set<string>();
  const globalOptSet = new Set<string>();
  const optionChoices: Array<{ pathKey: string; flag: string; choices: string[] }> = [];

  for (const opt of rootOptions) {
    if (opt.takesValue) {
      const target = opt.optionalValue ? globalOptSet : globalReqSet;
      if (opt.long) target.add(opt.long);
      if (opt.short) target.add(opt.short);
    }
    if (opt.choices.length > 0) {
      if (opt.long) optionChoices.push({ pathKey: "*", flag: opt.long, choices: opt.choices });
      if (opt.short) optionChoices.push({ pathKey: "*", flag: opt.short, choices: opt.choices });
    }
  }

  const scopedRequired = new Map<string, string[]>();
  const scopedOptional = new Map<string, string[]>();

  for (const { pathKey, cmd } of nodes) {
    if (!pathKey) continue;
    const reqSet = new Set<string>();
    const optSet = new Set<string>();
    for (const opt of cmd.options) {
      if (opt.takesValue) {
        const target = opt.optionalValue ? optSet : reqSet;
        if (opt.long) target.add(opt.long);
        if (opt.short) target.add(opt.short);
      }
      if (opt.choices.length > 0) {
        if (opt.long) optionChoices.push({ pathKey, flag: opt.long, choices: opt.choices });
        if (opt.short) optionChoices.push({ pathKey, flag: opt.short, choices: opt.choices });
      }
    }
    if (reqSet.size > 0) scopedRequired.set(pathKey, [...reqSet].sort());
    if (optSet.size > 0) scopedOptional.set(pathKey, [...optSet].sort());
  }

  return {
    globalRequired: [...globalReqSet].sort(),
    globalOptional: [...globalOptSet].sort(),
    scopedRequired,
    scopedOptional,
    optionChoices,
  };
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

function completionBinNames(primaryBin: string): string[] {
  return primaryBin === "nous" ? ["nous", "agentos"] : [primaryBin];
}

export function generateBashCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const bins = completionBinNames(bin);
  const nodes = flattenCommandTree(tree);
  const globalFlags = collectOptionTokens(tree.options);
  const { globalRequired, globalOptional, scopedRequired, scopedOptional, optionChoices } =
    collectScopedValueFlags(nodes, tree.options);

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
    "  local cur prev i word next_word cmd_path next_path",
    `  cur="\${COMP_WORDS[COMP_CWORD]}"`,
    `  prev=""`,
    `  if [ "\${COMP_CWORD}" -gt 0 ]; then`,
    `    prev="\${COMP_WORDS[COMP_CWORD-1]}"`,
    "  fi",
    `  cmd_path=""`,
    "  local skip_next=0",
    `  for ((i = 1; i < COMP_CWORD; i++)); do`,
    `    word="\${COMP_WORDS[i]}"`,
    '    if [ "$skip_next" -eq 1 ]; then',
    "      skip_next=0",
    "      continue",
    "    fi",
    '    if [[ "$word" == -* ]]; then',
    '      if [[ "$word" == *=* ]]; then',
    "        continue",
    "      fi",
    '      case "${cmd_path}::${word}" in',
  ];

  for (const [pathKey, flags] of scopedRequired) {
    const pattern = flags.map((f) => `"${pathKey}::${f}"`).join("|");
    lines.push(`        ${pattern})`);
    lines.push("          skip_next=1");
    lines.push("          continue");
    lines.push("          ;;");
  }
  for (const [pathKey, flags] of scopedOptional) {
    const pattern = flags.map((f) => `"${pathKey}::${f}"`).join("|");
    lines.push(`        ${pattern})`);
    lines.push(`          if [ $((i + 1)) -lt "\${COMP_CWORD}" ]; then`);
    lines.push(`            next_word="\${COMP_WORDS[i+1]}"`);
    lines.push('            if [[ "$next_word" != -* ]]; then');
    lines.push("              skip_next=1");
    lines.push("            fi");
    lines.push("          fi");
    lines.push("          continue");
    lines.push("          ;;");
  }
  lines.push("      esac");

  if (globalRequired.length > 0 || globalOptional.length > 0) {
    lines.push('      case "$word" in');
    if (globalRequired.length > 0) {
      lines.push(`        ${globalRequired.join("|")})`);
      lines.push("          skip_next=1");
      lines.push("          continue");
      lines.push("          ;;");
    }
    if (globalOptional.length > 0) {
      lines.push(`        ${globalOptional.join("|")})`);
      lines.push(`          if [ $((i + 1)) -lt "\${COMP_CWORD}" ]; then`);
      lines.push(`            next_word="\${COMP_WORDS[i+1]}"`);
      lines.push('            if [[ "$next_word" != -* ]]; then');
      lines.push("              skip_next=1");
      lines.push("            fi");
      lines.push("          fi");
      lines.push("          continue");
      lines.push("          ;;");
    }
    lines.push("      esac");
  }

  lines.push("      continue");
  lines.push("    fi");
  lines.push('    next_path=""');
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

  if (optionChoices.length > 0) {
    lines.push('  local opt_choices=""');
    lines.push('  case "${cmd_path}::${prev}" in');
    for (const entry of optionChoices) {
      if (entry.pathKey === "*") continue;
      lines.push(`    "${entry.pathKey}::${entry.flag}") opt_choices="${uniqueSorted(entry.choices).join(" ")}" ;;`);
    }
    lines.push("  esac");
    const globalChoices = optionChoices.filter((e) => e.pathKey === "*");
    if (globalChoices.length > 0) {
      lines.push('  if [ -z "$opt_choices" ]; then');
      lines.push('    case "$prev" in');
      for (const entry of globalChoices) {
        lines.push(`      "${entry.flag}") opt_choices="${uniqueSorted(entry.choices).join(" ")}" ;;`);
      }
      lines.push("    esac");
      lines.push("  fi");
    }
    lines.push('  if [ -n "$opt_choices" ]; then');
    lines.push('    COMPREPLY=( $(compgen -W "$opt_choices" -- "$cur") )');
    lines.push("    return 0");
    lines.push("  fi");
    lines.push("");
  }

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
  for (const b of bins) {
    lines.push(`complete -o default -F _${bin}_completions ${b}`);
  }
  return `${lines.join("\n")}\n`;
}

export function generateZshCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const bins = completionBinNames(bin);
  const nodes = flattenCommandTree(tree);
  const { globalRequired, globalOptional, scopedRequired, scopedOptional, optionChoices } =
    collectScopedValueFlags(nodes, tree.options);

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
    `#compdef ${bins.join(" ")}`,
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
    "  local cur prev word next_word cmd_path next_path skip_next i",
    `  cur="\${words[CURRENT]}"`,
    '  prev=""',
    "  if (( CURRENT > 2 )); then",
    `    prev="\${words[CURRENT-1]}"`,
    "  fi",
    `  cmd_path=""`,
    "  skip_next=0",
    "  for (( i = 2; i < CURRENT; i++ )); do",
    `    word="\${words[i]}"`,
    "    if (( skip_next )); then",
    "      skip_next=0",
    "      continue",
    "    fi",
    '    if [[ "$word" == -* ]]; then',
    '      if [[ "$word" == *=* ]]; then',
    "        continue",
    "      fi",
    '      case "${cmd_path}::${word}" in',
  ];

  for (const [pathKey, flags] of scopedRequired) {
    const pattern = flags.map((f) => `'${escapeSingleQuotes(`${pathKey}::${f}`)}'`).join("|");
    lines.push(`        ${pattern})`);
    lines.push("          skip_next=1");
    lines.push("          continue");
    lines.push("          ;;");
  }
  for (const [pathKey, flags] of scopedOptional) {
    const pattern = flags.map((f) => `'${escapeSingleQuotes(`${pathKey}::${f}`)}'`).join("|");
    lines.push(`        ${pattern})`);
    lines.push("          if (( i + 1 < CURRENT )); then");
    lines.push(`            next_word="\${words[i+1]}"`);
    lines.push('            if [[ "$next_word" != -* ]]; then');
    lines.push("              skip_next=1");
    lines.push("            fi");
    lines.push("          fi");
    lines.push("          continue");
    lines.push("          ;;");
  }
  lines.push("      esac");

  if (globalRequired.length > 0 || globalOptional.length > 0) {
    lines.push('      case "$word" in');
    if (globalRequired.length > 0) {
      lines.push(`        ${globalRequired.join("|")})`);
      lines.push("          skip_next=1");
      lines.push("          continue");
      lines.push("          ;;");
    }
    if (globalOptional.length > 0) {
      lines.push(`        ${globalOptional.join("|")})`);
      lines.push("          if (( i + 1 < CURRENT )); then");
      lines.push(`            next_word="\${words[i+1]}"`);
      lines.push('            if [[ "$next_word" != -* ]]; then');
      lines.push("              skip_next=1");
      lines.push("            fi");
      lines.push("          fi");
      lines.push("          continue");
      lines.push("          ;;");
    }
    lines.push("      esac");
  }

  lines.push("      continue");
  lines.push("    fi");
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

  if (optionChoices.length > 0) {
    lines.push("  local -a opt_choices");
    lines.push('  case "${cmd_path}::${prev}" in');
    for (const entry of optionChoices) {
      if (entry.pathKey === "*") continue;
      const vals = uniqueSorted(entry.choices)
        .map((ch) => `'${escapeZshDescribe(ch)}:${escapeZshDescribe(ch)}'`)
        .join(" ");
      lines.push(`    '${escapeSingleQuotes(`${entry.pathKey}::${entry.flag}`)}') opt_choices=(${vals}) ;;`);
    }
    lines.push("  esac");
    const globalChoices = optionChoices.filter((e) => e.pathKey === "*");
    if (globalChoices.length > 0) {
      lines.push("  if (( ${#opt_choices[@]} == 0 )); then");
      lines.push('    case "$prev" in');
      for (const entry of globalChoices) {
        const vals = uniqueSorted(entry.choices)
          .map((ch) => `'${escapeZshDescribe(ch)}:${escapeZshDescribe(ch)}'`)
          .join(" ");
        lines.push(`      '${escapeSingleQuotes(entry.flag)}') opt_choices=(${vals}) ;;`);
      }
      lines.push("    esac");
      lines.push("  fi");
    }
    lines.push("  if (( ${#opt_choices[@]} > 0 )); then");
    lines.push(`    _describe -t values '${bin} option values' opt_choices`);
    lines.push("    return 0");
    lines.push("  fi");
    lines.push("");
  }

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
  lines.push(`  compdef _${bin} ${bins.join(" ")}`);
  lines.push("fi");
  return `${lines.join("\n")}\n`;
}

export function generateFishCompletion(tree: IntrospectedCommand): string {
  const bin = tree.name || "nous";
  const bins = completionBinNames(bin);
  const nodes = flattenCommandTree(tree);
  const { globalRequired, globalOptional, scopedRequired, scopedOptional } =
    collectScopedValueFlags(nodes, tree.options);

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
    "  set -l idx 1",
    "  set -l total (count $tokens)",
    "  while test $idx -le $total",
    "    set -l word $tokens[$idx]",
    "    if test $skip_next -eq 1",
    "      set skip_next 0",
    "      set idx (math $idx + 1)",
    "      continue",
    "    end",
    "    if string match -q -- '-*' $word",
    "      if string match -q -- '*=*' $word",
    "        set idx (math $idx + 1)",
    "        continue",
    "      end",
    '      switch "$cmd_path::$word"',
  ];

  for (const [pathKey, flags] of scopedRequired) {
    const cases = flags.map((f) => `'${escapeFishString(`${pathKey}::${f}`)}'`).join(" ");
    lines.push(`        case ${cases}`);
    lines.push("          set skip_next 1");
    lines.push("          set idx (math $idx + 1)");
    lines.push("          continue");
  }
  for (const [pathKey, flags] of scopedOptional) {
    const cases = flags.map((f) => `'${escapeFishString(`${pathKey}::${f}`)}'`).join(" ");
    lines.push(`        case ${cases}`);
    lines.push("          if test $idx -lt $total");
    lines.push("            set -l next_idx (math $idx + 1)");
    lines.push("            if not string match -q -- '-*' $tokens[$next_idx]");
    lines.push("              set skip_next 1");
    lines.push("            end");
    lines.push("          end");
    lines.push("          set idx (math $idx + 1)");
    lines.push("          continue");
  }
  lines.push("      end");

  if (globalRequired.length > 0 || globalOptional.length > 0) {
    lines.push("      switch $word");
    if (globalRequired.length > 0) {
      lines.push(`        case ${globalRequired.map((f) => `'${escapeFishString(f)}'`).join(" ")}`);
      lines.push("          set skip_next 1");
      lines.push("          set idx (math $idx + 1)");
      lines.push("          continue");
    }
    if (globalOptional.length > 0) {
      lines.push(`        case ${globalOptional.map((f) => `'${escapeFishString(f)}'`).join(" ")}`);
      lines.push("          if test $idx -lt $total");
      lines.push("            set -l next_idx (math $idx + 1)");
      lines.push("            if not string match -q -- '-*' $tokens[$next_idx]");
      lines.push("              set skip_next 1");
      lines.push("            end");
      lines.push("          end");
      lines.push("          set idx (math $idx + 1)");
      lines.push("          continue");
    }
    lines.push("      end");
  }

  lines.push("      set idx (math $idx + 1)");
  lines.push("      continue");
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
  lines.push('    if test -n "$next_path"');
  lines.push("      set cmd_path $next_path");
  lines.push("    end");
  lines.push("    set idx (math $idx + 1)");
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
    if (opt.takesValue && !opt.optionalValue) parts.push("-r");
    if (opt.choices.length > 0) {
      parts.push(`-f -a '${opt.choices.map((ch) => escapeFishString(ch)).join(" ")}'`);
    }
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
        if (opt.takesValue && !opt.optionalValue) parts.push("-r");
        if (opt.choices.length > 0) {
          parts.push(`-f -a '${opt.choices.map((ch) => escapeFishString(ch)).join(" ")}'`);
        }
        if (opt.description) parts.push(`-d '${escapeFishString(opt.description)}'`);
        lines.push(parts.join(" "));
      }
    }
  }

  for (const extraBin of bins) {
    if (extraBin === bin) continue;
    lines.push("");
    lines.push(`complete -c ${extraBin} -e`);
    lines.push(`complete -c ${extraBin} -w ${bin}`);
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
    .action((rawShell: string) => {
      const asJson = ctx.json();
      const shell = parseCompletionShell(rawShell);
      const script = generateCompletionScript(program, shell);
      if (asJson) {
        printOut({ ok: true, shell, script }, true);
      } else {
        printOut(script.trimEnd(), false);
      }
    });
}
