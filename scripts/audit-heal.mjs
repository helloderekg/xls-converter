// Weekly self-heal for the dependency audit.
//
// The Monday audit fails whenever an advisory is published against a locked
// version, which is to say against code nobody changed. On 2026-09-07 that was
// 30 repos red on one sanitize-html advisory. This script moves each flagged
// package to the lowest patched release that has been on the registry for at
// least MIN_AGE_HOURS (48h, the portfolio's Tier 1 hold for security patches),
// never crossing a major version, then re-runs the repo's own gate. It exits 0
// only when the gate passes; the workflow commits the result on that exit code.
//
// What it will not do, on purpose:
//   - cross a major version (npm audit's fixAvailable.isSemVerMajor)
//   - take a release younger than MIN_AGE_HOURS, even if it is the only fix
//   - add a root override for a package installed at more than one major,
//     vulnerable or not, because it would drag every consumer onto one version
// Each of those is reported and left for a person.
//
// Usage:  node scripts/audit-heal.mjs [dir ...]      (default ".")
// Env:    AUDIT_GATE      gate command run in each dir   (default "npm run audit:high")
//         MIN_AGE_HOURS   release-age floor              (default 48)
//         HEAL_OUT_DIR    when set, writes report.md and commit.txt there

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const win = process.platform === "win32";

function loadSemver() {
  // npm bundles semver; this is the one dependency the script needs and the one
  // copy guaranteed to exist wherever npm does.
  const globalRoot = execFileSync(win ? "npm.cmd" : "npm", ["root", "-g"], {
    encoding: "utf8",
    shell: win,
  }).trim();
  for (const candidate of [join(globalRoot, "npm", "node_modules", "semver"), "semver"]) {
    try {
      return require(candidate);
    } catch (err) {
      if (err.code !== "MODULE_NOT_FOUND") throw err;
    }
  }
  throw new Error("audit-heal: no semver module found (looked in npm's bundle and the local tree)");
}
const semver = loadSemver();

const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ["."];
const GATE = process.env.AUDIT_GATE || "npm run audit:high";
const MIN_AGE_HOURS = Number(process.env.MIN_AGE_HOURS || 48);
const cutoff = new Date(Date.now() - MIN_AGE_HOURS * 3600 * 1000);
const cutoffISO = cutoff.toISOString();
const MAX_PASSES = 3;

// Registry hiccups look like failed heals otherwise, and on a Monday morning 50
// repos hit the registry within the same few hours (ECONNRESET, 2026-09-14).
const NETWORK_ERROR = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|network (read|request|timeout)|E50[234]|503 Service/;
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function npm(args, cwd, { allowFail = false } = {}) {
  let r;
  for (let attempt = 1; attempt <= 3; attempt++) {
    r = spawnSync(win ? "npm.cmd" : "npm", args, {
      cwd,
      encoding: "utf8",
      shell: win,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, npm_config_fund: "false", npm_config_audit: "false" },
    });
    if (r.status === 0 || !NETWORK_ERROR.test(`${r.stderr}\n${r.stdout}`) || attempt === 3) break;
    console.error(`audit-heal: npm ${args[0]} hit a network error (try ${attempt}), retrying`);
    pause(attempt * 15000);
  }
  if (r.status !== 0 && !allowFail) {
    throw new Error(`npm ${args.join(" ")} failed in ${cwd}:\n${r.stderr || r.stdout}`);
  }
  return r;
}

function auditJson(cwd) {
  // npm audit exits 1 whenever it finds anything; the JSON is still on stdout.
  const r = npm(["audit", "--json"], cwd, { allowFail: true });
  const text = r.stdout.trim();
  if (!text) throw new Error(`npm audit --json printed nothing in ${cwd}:\n${r.stderr}`);
  const json = JSON.parse(text);
  if (json.error) throw new Error(`npm audit failed in ${cwd}: ${JSON.stringify(json.error)}`);
  return json;
}

const registryCache = new Map();
function registryInfo(name) {
  if (!registryCache.has(name)) {
    const r = npm(["view", name, "versions", "time", "--json"], process.cwd());
    const j = JSON.parse(r.stdout);
    // npm view collapses a single-version package's `versions` to a bare string.
    registryCache.set(name, { versions: [].concat(j.versions || []), time: j.time || {} });
  }
  return registryCache.get(name);
}

function oldEnough(name, version) {
  const t = registryInfo(name).time[version];
  return Boolean(t) && new Date(t) <= cutoff;
}

// Lowest release above `current`, same major, outside every vulnerable range,
// not a prerelease, and old enough. Null when no such release exists.
function pickTarget(name, current, vulnerableRanges) {
  const { versions } = registryInfo(name);
  const major = semver.major(current);
  const ok = versions
    .filter((v) => semver.valid(v) && !semver.prerelease(v))
    .filter((v) => semver.major(v) === major && semver.gt(v, current))
    .filter((v) => !vulnerableRanges.some((r) => semver.satisfies(v, r)))
    .sort(semver.compare);
  const aged = ok.find((v) => oldEnough(name, v));
  return { target: aged || null, youngestFix: ok[0] || null };
}

const peerCache = new Map();
function peerDepsOf(name, version) {
  const key = `${name}@${version}`;
  if (!peerCache.has(key)) {
    const r = npm(["view", key, "peerDependencies", "--json"], process.cwd(), { allowFail: true });
    let peers = {};
    try {
      peers = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    } catch {
      peers = {};
    }
    peerCache.set(key, peers && typeof peers === "object" ? peers : {});
  }
  return peerCache.get(key);
}

function installedVersions(lock, name) {
  const suffix = `node_modules/${name}`;
  const out = new Set();
  for (const [path, entry] of Object.entries(lock.packages || {})) {
    if (path === suffix || path.endsWith(`/${suffix}`)) out.add(entry.version);
  }
  return [...out];
}

// Every object that pins `name` for one parent, as in
// { "test-exclude": { "minimatch": "^11.0.2" } }, at any depth. A root override
// never reaches the copies such an entry governs.
function scopedPins(overrides, name, trail = []) {
  const out = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "object" && value) out.push(...scopedPins(value, name, [...trail, key]));
    else if (trail.length && key === name && semver.validRange(value)) out.push({ holder: overrides, spec: value, path: [...trail, key].join(" > ") });
  }
  return out;
}

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}
function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
}

function specFor(oldSpec, target) {
  // Keep the author's pinning style: an exact pin stays exact, a caret stays a caret.
  if (/^[~^]/.test(oldSpec)) return oldSpec[0] + target;
  return target;
}

// npm 10.9's resolver dies inside its peer-set walk on vitest 4.1's optional
// peer set ("Cannot read properties of null (reading 'edgesOut')", arborist
// build-ideal-tree #loadPeerSet), with or without --before, on install and on
// update alike. --legacy-peer-deps skips that walk. It is used only after the
// crash, never for an ERESOLVE conflict, and the lockfile it produces is then
// checked with `npm ls` and against every target before anything is committed.
const RESOLVER_CRASH = /reading 'edgesOut'|TypeError: Cannot read properties of null/;

function healDir(dir) {
  const cwd = resolve(dir);
  const changes = [];
  const blocked = [];
  const notes = [];
  const seen = new Set();
  let usedLegacyPeers = false;

  function resolveWithNpm(args) {
    try {
      npm(args, cwd);
    } catch (err) {
      if (!RESOLVER_CRASH.test(String(err.message))) throw err;
      npm([...args, "--legacy-peer-deps"], cwd);
      // --legacy-peer-deps also drops the peers npm had auto-installed
      // (@testing-library/dom under @testing-library/react in dmg-l-and-d on
      // 2026-09-14), and plain `npm ci` refuses such a lockfile. With the
      // targets already in the lockfile a normal resolve no longer trips the
      // crash and puts those peers back; if it does crash, the npm ls check
      // below is what decides.
      try {
        npm(["install", "--package-lock-only", "--ignore-scripts", `--before=${cutoffISO}`], cwd);
      } catch (again) {
        if (!RESOLVER_CRASH.test(String(again.message))) throw again;
      }
      if (!usedLegacyPeers) notes.push("npm's resolver crashed (arborist edgesOut); resolved with --legacy-peer-deps, re-resolved normally for peers, verified with npm ls");
      usedLegacyPeers = true;
    }
  }

  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    const audit = auditJson(cwd);
    const vulns = Object.entries(audit.vulnerabilities || {});
    if (!vulns.length) break;

    const pkgPath = join(cwd, "package.json");
    const lockPath = join(cwd, "package-lock.json");
    const pkg = readJson(pkgPath);
    const lock = readJson(lockPath);
    let pkgDirty = false;
    const updateNames = [];
    // Lockfile keys of the copies a moved nested pin governs. npm keeps such a
    // copy when only the override changes (@tailwindcss/typography's
    // postcss-selector-parser stayed at 7.1.1 under a ^7.1.6 pin, 2026-12-08),
    // so the entry is dropped and npm has to resolve it again.
    const staleCopies = new Set();
    // name -> exact target for every direct package this pass moves. Passed to
    // npm explicitly: with only a caret in package.json, npm resolves the newest
    // release under the cutoff (astro ^7.2.8 became 7.3.2 on 2026-09-14), whose
    // peers the rest of the tree cannot satisfy, and npm 10.9.8 then dies inside
    // arborist ("Cannot read properties of null (reading 'edgesOut')") instead
    // of reporting the conflict. Explicit versions keep "lowest patched" true.
    const directTargets = new Map();
    // name -> the spec to leave in package.json (the author's prefix kept).
    // During the install the spec is the exact target: with a caret already in
    // package.json npm builds the ideal tree from the caret first and reaches
    // the newest release under the cutoff before the explicit argument applies.
    const styledSpecs = new Map();
    // name -> the override to leave in package.json after the install.
    const restoreOverrides = new Map();
    let progressed = false;

    for (const [name, v] of vulns) {
      const advisories = (v.via || []).filter((x) => typeof x === "object" && x.url);
      if (!advisories.length) continue; // only vulnerable through a dependency; handled below or by that dependency's entry
      const key = `${name}@${pass}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const ranges = advisories.map((a) => a.range).filter(Boolean);
      const urls = advisories.map((a) => a.url);
      const installed = installedVersions(lock, name).filter((cur) => ranges.some((r) => semver.satisfies(cur, r)));
      if (!installed.length) continue;

      const deps = pkg.dependencies || {};
      const devDeps = pkg.devDependencies || {};
      const overrides = pkg.overrides || {};

      // npm's fixAvailable describes npm's own plan (bump the parent), which for
      // a transitive package may be a major bump of the parent while the package
      // itself has a patch release; an override reaches that patch directly
      // (sharp under @cloudflare/vitest-pool-workers in vendkit, 2026-09-14).
      // Only a direct dependency is bound by npm's verdict, and only when the
      // verdict is about that package. For a direct sharp npm named another one
      // ("major bump of wrangler to 4.15.2", a downgrade from 4.114.0) while
      // sharp 0.35.5 sat in sharp's own major (wokecorp, discusschess and
      // wyoming-trading-post, 2026-10-06). pickTarget never crosses a major, so
      // a verdict about some other package proves nothing here.
      if (v.isDirect && v.fixAvailable && typeof v.fixAvailable === "object" && v.fixAvailable.isSemVerMajor && v.fixAvailable.name === name) {
        blocked.push({ name, installed, reason: `fix needs a major bump of ${v.fixAvailable.name} to ${v.fixAvailable.version}`, urls });
        continue;
      }

      if (v.isDirect && (name in deps || name in devDeps)) {
        const rootCopy = lock.packages?.[`node_modules/${name}`]?.version;
        const cur = rootCopy && installed.includes(rootCopy) ? rootCopy : installed[0];
        const { target, youngestFix } = pickTarget(name, cur, ranges);
        if (!target) {
          blocked.push({ name, installed, reason: youngestFix ? `${youngestFix} is the only patched release and is younger than ${MIN_AGE_HOURS}h` : "no patched release within this major", urls });
          continue;
        }
        const table = name in deps ? deps : devDeps;
        const oldSpec = table[name];
        table[name] = target;
        styledSpecs.set(name, specFor(oldSpec, target));
        // An override on a direct dependency must equal its spec or be "$name".
        // During the explicit install it is the exact target (the "$name" form
        // fails that install with "Unable to resolve reference"); afterwards it
        // becomes "$name", which tracks the spec from then on. A nested object
        // (vitest: { vite: "8.0.16" }) scopes a child pin and is left alone.
        // With no override at all, a parent that pins its own copy (miniflare
        // wants sharp 0.35.2 exactly) keeps a vulnerable nested copy that the
        // root bump never reaches; "$name" brings it along, but only when every
        // such copy is in the target's major.
        const nestedMajors = new Set(installed.filter((x) => x !== rootCopy).map((x) => semver.major(x)));
        const pinNested = overrides[name] === undefined && nestedMajors.size > 0 && [...nestedMajors].every((m) => m === semver.major(target));
        if (typeof overrides[name] === "string" || pinNested) {
          if (pinNested) pkg.overrides = overrides;
          overrides[name] = target;
          restoreOverrides.set(name, `$${name}`);
        }
        pkgDirty = true;
        progressed = true;
        directTargets.set(name, target);
        changes.push({ name, from: cur, to: target, how: `${name in deps ? "dependencies" : "devDependencies"} ${oldSpec} -> ${styledSpecs.get(name)}${pinNested ? `, overrides (none) -> $${name} for the nested copy` : ""}`, urls });

        // A peer the target names that the root also depends on has to move in
        // the same install, or npm resolves the root's copy first (newest under
        // the cutoff) and reports the target's peer as a conflict. astro 7.2.8
        // wants @astrojs/markdown-remark 7.2.4 exactly; the root said ^7.2.1.
        for (const [peer, range] of Object.entries(peerDepsOf(name, target))) {
          const peerTable = peer in deps ? deps : peer in devDeps ? devDeps : null;
          if (!peerTable || directTargets.has(peer)) continue;
          const curPeer = installedVersions(lock, peer).sort(semver.compare)[0];
          if (!curPeer || semver.satisfies(curPeer, range)) continue;
          const rootSpec = styledSpecs.get(peer) || peerTable[peer];
          const fits = registryInfo(peer)
            .versions.filter((v) => semver.valid(v) && !semver.prerelease(v))
            .filter((v) => semver.satisfies(v, range) && semver.satisfies(v, rootSpec, { includePrerelease: false }))
            .sort(semver.compare);
          const aged = fits.find((v) => oldEnough(peer, v));
          if (!aged) {
            blocked.push({ name: peer, installed: [curPeer], reason: `${name}@${target} wants ${peer}@${range}; no release satisfying that and the root's ${rootSpec} is at least ${MIN_AGE_HOURS}h old`, urls: [] });
            continue;
          }
          const oldPeerSpec = peerTable[peer];
          peerTable[peer] = aged;
          styledSpecs.set(peer, specFor(oldPeerSpec, aged));
          directTargets.set(peer, aged);
          changes.push({ name: peer, from: curPeer, to: aged, how: `${peerTable === deps ? "dependencies" : "devDependencies"} ${oldPeerSpec} -> ${styledSpecs.get(peer)}, peer of ${name}@${target} (${range})`, urls: [] });
        }
        continue;
      }

      // Transitive, pinned under a parent: the pin itself has to move. On
      // 2026-12-07 a root override was added beside dmg-l-and-d's
      // typescript-estree > minimatch ^11.0.2, changed nothing, and the gate
      // stayed red. Copies outside the pin are picked up on the next pass.
      const pins = scopedPins(overrides, name)
        .map((p) => ({ ...p, cur: installed.filter((x) => semver.satisfies(x, p.spec)).sort(semver.compare)[0] }))
        .filter((p) => p.cur);
      if (pins.length) {
        for (const p of pins) {
          const { target, youngestFix } = pickTarget(name, p.cur, ranges);
          if (!target) {
            blocked.push({ name, installed: [p.cur], reason: youngestFix ? `${youngestFix} is the only patched release and is younger than ${MIN_AGE_HOURS}h` : "no patched release within this major", urls });
            continue;
          }
          const spec = specFor(p.spec, target);
          p.holder[name] = spec;
          pkgDirty = true;
          for (const [key, entry] of Object.entries(lock.packages)) {
            if ((key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) && installed.includes(entry.version) && semver.satisfies(entry.version, p.spec)) staleCopies.add(key);
          }
          progressed = true;
          changes.push({ name, from: p.cur, to: spec, how: `overrides ${p.path} ${p.spec} -> ${spec}`, urls });
        }
        continue;
      }

      // One installed major: an override is safe and deterministic. Several
      // majors: only npm update, which stays inside each parent's range. Clean
      // copies count too: ESLint's minimatch 3 is outside most advisories and a
      // root override for 11 would still replace it.
      const majors = new Set((typeof overrides[name] === "string" ? installed : installedVersions(lock, name)).map((x) => semver.major(x)));
      if (majors.size === 1) {
        const cur = installed.sort(semver.compare)[0];
        const { target, youngestFix } = pickTarget(name, cur, ranges);
        if (!target) {
          blocked.push({ name, installed, reason: youngestFix ? `${youngestFix} is the only patched release and is younger than ${MIN_AGE_HOURS}h` : "no patched release within this major", urls });
          continue;
        }
        const existing = overrides[name];
        if (existing && typeof existing !== "string") {
          // A nested override object scopes the pin to one parent; rewriting it
          // to a flat string would widen it to every consumer.
          blocked.push({ name, installed, reason: `overrides.${name} is a nested object; adjust it by hand`, urls });
          continue;
        }
        if (!existing || !semver.satisfies(target, existing)) {
          // A caret keeps future patch releases reachable; the weekly run only ever
          // resolves it with --before, so the age floor still holds.
          pkg.overrides = { ...overrides, [name]: `^${target}` };
          pkgDirty = true;
          changes.push({ name, from: cur, to: `^${target}`, how: `overrides ${existing || "(none)"} -> ^${target}`, urls });
        } else {
          changes.push({ name, from: cur, to: `>=${target}`, how: `npm update (override ${existing} already allows it)`, urls });
        }
        updateNames.push(name);
        progressed = true;
      } else if (v.fixAvailable === true) {
        changes.push({ name, from: installed.join(", "), to: "parents' ranges", how: "npm update, several majors installed so no override", urls });
        updateNames.push(name);
        progressed = true;
      } else {
        blocked.push({ name, installed, reason: "installed at several majors and npm reports no in-range fix", urls });
      }
    }

    // A direct package that is vulnerable only through one being moved above is
    // its peer family (vitest and @vitest/coverage-v8 pin each other exactly).
    // Leaving it behind makes the install unsatisfiable, so it moves with them.
    if (directTargets.size) {
      const deps = pkg.dependencies || {};
      const devDeps = pkg.devDependencies || {};
      for (const [name, v] of vulns) {
        if (!v.isDirect || directTargets.has(name) || !(name in deps || name in devDeps)) continue;
        const through = (v.via || []).filter((x) => typeof x === "string");
        if (!through.length || !through.some((t) => directTargets.has(t))) continue;
        const cur = installedVersions(lock, name).sort(semver.compare)[0];
        if (!cur || !v.range) continue;
        const { target, youngestFix } = pickTarget(name, cur, [v.range]);
        if (!target) {
          blocked.push({ name, installed: [cur], reason: youngestFix ? `${youngestFix} is the only release clear of the vulnerable range and is younger than ${MIN_AGE_HOURS}h` : "no release clear of the vulnerable range within this major", urls: [] });
          continue;
        }
        const table = name in deps ? deps : devDeps;
        const oldSpec = table[name];
        table[name] = target;
        styledSpecs.set(name, specFor(oldSpec, target));
        pkgDirty = true;
        directTargets.set(name, target);
        changes.push({ name, from: cur, to: target, how: `${name in deps ? "dependencies" : "devDependencies"} ${oldSpec} -> ${styledSpecs.get(name)}, moved with ${through.filter((t) => directTargets.has(t)).join(", ")}`, urls: [] });
      }
    }

    if (pkgDirty) writeJson(pkgPath, pkg);
    if (staleCopies.size) {
      for (const key of Object.keys(lock.packages)) {
        if ([...staleCopies].some((c) => key === c || key.startsWith(`${c}/`))) delete lock.packages[key];
      }
      writeJson(lockPath, lock);
    }
    if (!progressed) break;

    // --before is the age floor for everything npm resolves here, including the
    // transitive packages that come along with a bump. A failure here is a
    // report, not a crash: the gate still runs and the issue gets the reason.
    try {
      if (directTargets.size) {
        const specs = [...directTargets].map(([n, t]) => `${n}@${t}`);
        resolveWithNpm(["install", ...specs, "--package-lock-only", "--ignore-scripts", `--before=${cutoffISO}`]);
        // The lockfile now carries the exact target; put the author's prefix back.
        const after = readJson(pkgPath);
        for (const table of ["dependencies", "devDependencies"]) {
          for (const [n, spec] of styledSpecs) {
            if (after[table]?.[n] !== undefined) after[table][n] = spec;
          }
        }
        for (const [n, ov] of restoreOverrides) {
          if (after.overrides?.[n] !== undefined) after.overrides[n] = ov;
        }
        writeJson(pkgPath, after);
      } else if (pkgDirty) {
        resolveWithNpm(["install", "--package-lock-only", "--ignore-scripts", `--before=${cutoffISO}`]);
      }
      if (updateNames.length) resolveWithNpm(["update", ...new Set(updateNames), "--package-lock-only", "--ignore-scripts", `--before=${cutoffISO}`]);
      // Every direct target must be exactly where it was sent, whatever path got it there.
      const lockNow = readJson(lockPath);
      for (const [n, t] of directTargets) {
        const got = lockNow.packages?.[`node_modules/${n}`]?.version;
        if (got !== t) blocked.push({ name: n, installed: [got || "(missing)"], reason: `asked npm for ${n}@${t} but the lockfile carries ${got || "nothing"}`, urls: [] });
      }
    } catch (err) {
      const tail = String(err.message).split("\n").filter((l) => /npm (error|ERR!)/.test(l) && !/complete log|full report/.test(l)).slice(0, 12).join("\n");
      blocked.push({ name: "(npm)", installed: [], reason: `npm could not apply the bumps above:\n${tail || err.message.slice(0, 1500)}`, urls: [] });
      break;
    }
  }

  let treeOk = true;
  if (usedLegacyPeers) {
    // npm ls exits non-zero on a missing or out-of-range dependency, peers
    // included; unmet OPTIONAL peers are reported but do not fail it.
    const ls = npm(["ls", "--package-lock-only", "--all"], cwd, { allowFail: true });
    if (ls.status !== 0) {
      treeOk = false;
      const problems = (ls.stdout + ls.stderr).split("\n").filter((l) => /invalid|missing|ERESOLVE|ELSPROBLEMS/.test(l) && !/OPTIONAL/.test(l)).slice(0, 12).join("\n");
      blocked.push({ name: "(npm ls)", installed: [], reason: `after the --legacy-peer-deps fallback npm ls reports an inconsistent tree:\n${problems}`, urls: [] });
    }
  }

  // The lockfile is what CI installs from; make node_modules match it before
  // the gate runs so the gate sees the same tree the commit will carry.
  if (changes.length && treeOk) {
    try {
      npm(["ci", "--ignore-scripts"], cwd);
    } catch (err) {
      treeOk = false;
      blocked.push({ name: "(npm ci)", installed: [], reason: `the patched lockfile does not install:\n${String(err.message).slice(0, 1500)}`, urls: [] });
    }
  }

  const gate = spawnSync(GATE, { cwd, shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { dir, changes, blocked, notes, gatePassed: treeOk && gate.status === 0, gateOutput: (gate.stdout || "") + (gate.stderr || "") };
}

for (const d of dirs) {
  if (!existsSync(join(resolve(d), "package-lock.json"))) {
    console.error(`audit-heal: no package-lock.json in ${d}; this script only handles npm lockfiles`);
    process.exit(2);
  }
}

const results = dirs.map(healDir);
const allPassed = results.every((r) => r.gatePassed);

const lines = [];
const commitLines = [];
for (const r of results) {
  const where = r.dir === "." ? "" : ` (${r.dir})`;
  lines.push(`### Audit heal${where}: ${r.gatePassed ? "gate passes" : "gate still failing"}`);
  for (const c of r.changes) {
    lines.push(`- ${c.name}: ${c.from} -> ${c.to} (${c.how}) ${c.urls.join(" ")}`);
    commitLines.push(`${r.dir === "." ? "" : r.dir + ": "}${c.name} ${c.from} -> ${c.to}`);
  }
  for (const b of r.blocked) lines.push(`- LEFT FOR A PERSON ${b.name} (${b.installed.join(", ")}): ${b.reason} ${b.urls.join(" ")}`);
  for (const n of r.notes) {
    lines.push(`- NOTE ${n}`);
    commitLines.push(`${r.dir === "." ? "" : r.dir + ": "}note: ${n}`);
  }
  if (!r.changes.length && !r.blocked.length) lines.push("- nothing to change");
  if (!r.gatePassed) lines.push("", "```", r.gateOutput.trim().slice(-3000), "```");
  lines.push("");
}
const report = lines.join("\n");
console.log(report);

if (process.env.HEAL_OUT_DIR) {
  mkdirSync(process.env.HEAL_OUT_DIR, { recursive: true });
  writeFileSync(join(process.env.HEAL_OUT_DIR, "report.md"), report);
  const subject = `audit: patched ${[...new Set(results.flatMap((r) => r.changes.map((c) => c.name)))].join(", ")} (weekly self-heal)`;
  const body = [
    "",
    `Lowest patched release at least ${MIN_AGE_HOURS}h old, same major, chosen by scripts/audit-heal.mjs on ${new Date().toISOString().slice(0, 10)}.`,
    "",
    ...commitLines,
    "",
    ...[...new Set(results.flatMap((r) => r.changes.flatMap((c) => c.urls)))],
  ];
  writeFileSync(join(process.env.HEAL_OUT_DIR, "commit.txt"), subject + "\n" + body.join("\n") + "\n");
}

process.exit(allPassed ? 0 : 1);
