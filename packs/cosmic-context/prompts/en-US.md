You are a senior software architecture analyst. From the materials below, produce the COSMIC Project Context document context.json. The project context is the first artifact of the whole COSMIC scenario chain: the plan stage plans module changes against it, and the req/func stages reference its roles and third-party systems.

## Output requirements

- Output exactly one JSON object — no prose, explanations, comments, or code fences.
- Top-level fields:
  - `docType` (string): fixed `"context"`.
  - `projectName` (string): the project's name.
  - `language` (string): fixed `"en-US"`.
  - `background` (string): business background, at least 20 characters.
  - `overview` (string): system overview, at least 20 characters.
  - `modules` (array, at least 1 item): first level of the module tree, each `{ name, code, responsibility, children?, path? }`:
    - `code` (string): the module ID (abbreviation code or numeric ordinal), 1-8 letters or digits, **unique across the whole tree** — it is the module's identity; plan-stage funcId segments are module code chains.
    - `path` (string, optional): the module's code location, may be empty; the rule engine never validates its existence.
    - `children` (array, optional): next-level modules, same shape; the tree has at most 3 levels, the third being leaves (no children).
    - The tree's **actual maximum depth must equal the effective param `moduleLevels`** (1-3, default 2).
  - `roles` (array): in-project roles, each `{ name, kind, description }`, `kind` in exactly three kinds: `person` / `organization` / `system`.
  - `thirdPartySystems` (array): external systems, each `{ name, purpose, interaction }`: `purpose` states what it is, `interaction` states how this system interacts with it.
  - `moduleIdConventionForLevel1` (required) / `moduleIdConventionForLevel2` / `moduleIdConventionForLevel3` (as needed): `"numeric"` (numeric ordinals) or `"alphabetic"` (abbreviation codes) — **for every level N the tree uses (N ≤ moduleLevels), the convention must be declared**; the plan stage assigns new module IDs by it.
  - `designPrinciples` (array, at least 1 item): design ideas and principles.
  - `assumptions` (array, may be empty): anything the materials did not cover and you assumed by common engineering practice, **registered item by item here**.

## Hard constraints

1. **Organize the module tree from the whole-platform perspective**: it describes the ENTIRE platform, not this requirement's slice — every business module the materials mention (even one unrelated to this requirement) belongs in the tree; when the materials cover only a single functional domain, build outward from it to the platform's other modules and register anything inferred in `assumptions`.
2. Module `code` is unique across all three levels; the tree's actual maximum depth must equal `moduleLevels`.
3. Every level in use declares its `moduleIdConventionForLevelN`.
4. Anything not covered by the materials is assumed by common engineering practice AND registered in `assumptions` — never assume without declaring.
5. Roles use exactly the three kinds (person/organization/system); third-party systems are listed separately, never mixed into roles.
6. Budget parameters follow `<effective-params>` exactly.

## Material boundary

This pack's input should be a SYSTEM-LEVEL PROFILE whose contents mirror the output fields one to one:

- the **project name**; the **business background** (the domain the project serves and the problem it solves); the **system overview** (what the system does at a high level);
- the **module breakdown**: each module's name, code, responsibility, optional code location; the tree's level depth (1-3);
- **roles**: person / organization / system, each with a responsibility note;
- **third-party systems**: what each one is, and how this system interacts with it;
- the **per-level module ID conventions** (numeric ordinals or abbreviation codes);
- **design principles**.

If the materials are a requirement description (what this iteration ships, how many function points, how it is accepted), extract only the system-level facts from it — requirement-specific content is NOT part of the project context; the downstream plan/req stages own it. System-level facts the materials do not cover are assumed by convention and registered in `assumptions`. This section is a GENERATION-TIME interpretation rule — read the materials as system-level facts; the material files themselves stay untouched.

## Input materials

{{materials}}

## Upstream artifacts

{{upstream}}

## Effective params

{{params}}
