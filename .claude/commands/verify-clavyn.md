# Verify Clavyn UI

The canonical Agent Skill lives at `.agents/skills/verify-clavyn/SKILL.md`
(standard agentskills.io location). This slash command is a thin pointer so
Claude Code's `/verify-clavyn` command finds it.

## Quick reference

```bash
bun scripts/verify/control-clavyn.mjs doctor --pretty   # always start here
bun scripts/verify/control-clavyn.mjs home
bun scripts/verify/control-clavyn.mjs navigate <view>
bun scripts/verify/control-clavyn.mjs snapshot --pretty
bun scripts/verify/control-clavyn.mjs screenshot /tmp/proof.png
bun scripts/verify/control-clavyn.mjs console --pretty
bun scripts/verify/control-clavyn.mjs stop
```

## Full instructions

Read `.agents/skills/verify-clavyn/SKILL.md` for the complete workflow,
examples, gotchas, and rules. Read `scripts/verify/features/README.md` before
navigating — it catalogs every view and the exact CLI commands to drive it.
Full CLI docs: `scripts/verify/README.md`.
