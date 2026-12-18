// Differences between the supported planning/implementation flows. Everything tool-specific lives here.
// - openspec:  original OpenSpec (https://openspec.dev, `openspec` CLI 2.x)
// - pocock:    a spec file outside the repo (to-spec template) + Matt Pocock's implement / tdd / code-review
//              skills; nothing but code and tests is committed

export type SpecTool = 'openspec' | 'pocock';

export interface SpecFlavor {
  tool: SpecTool;
  /** openspec-style change artifacts in the repo, or a spec file outside it. */
  kind: 'openspec' | 'pocock';
  /** The repository needs an openspec/ directory. */
  needsOpenSpec: boolean;
  /** Display name used in prompts. */
  name: string;
  cli: string;
  skills: { explore: string; propose: string; apply: string; verify: string; archive: string };
  /** The verify skill is not in OpenSpec's default ("core") profile. */
  verifyMayBeMissing: boolean;
  /** Non-interactive command to initialise the tool in a repository. */
  initCommand: string;
  /** How the user installs the skills for Claude Code. */
  installHint: string;
}

export const FLAVORS: Record<SpecTool, SpecFlavor> = {
  openspec: {
    tool: 'openspec',
    kind: 'openspec',
    needsOpenSpec: true,
    name: 'OpenSpec',
    cli: 'openspec',
    skills: {
      explore: 'openspec-explore',
      propose: 'openspec-propose',
      apply: 'openspec-apply-change',
      verify: 'openspec-verify-change',
      archive: 'openspec-archive-change',
    },
    verifyMayBeMissing: true,
    initCommand: 'openspec init --tools claude --no-animation',
    installHint: 'openspec init --tools claude (verify needs the expanded profile: openspec config profile, then openspec update)',
  },
  pocock: {
    tool: 'pocock',
    kind: 'pocock',
    needsOpenSpec: false,
    name: "spec + Matt Pocock's implement/tdd/code-review",
    cli: '',
    // Skill folders read from workflow.pocockSkillsDir (not loaded as Claude Code skills).
    skills: { explore: '', propose: 'to-spec', apply: 'implement', verify: '', archive: '' },
    verifyMayBeMissing: false,
    initCommand: '',
    installHint: "Matt Pocock's skills (implement, tdd, code-review, to-spec) in workflow.pocockSkillsDir",
  },
};

/** Skill folders the pocock flow reads from workflow.pocockSkillsDir. */
export const POCOCK_SKILLS = ['to-spec', 'implement', 'tdd', 'code-review'] as const;

export function flavorOf(tool: SpecTool): SpecFlavor {
  return FLAVORS[tool];
}
