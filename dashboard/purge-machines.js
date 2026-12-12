'use strict';
// Delete whole machines: every event they reported, their heartbeat and their
// screenshot blobs. Removed machines disappear from the dashboard dropdown and
// stop being scanned on every page load.
//
//   node dashboard/purge-machines.js                     list machines
//   node dashboard/purge-machines.js --dry-run mos d27    report only
//   node dashboard/purge-machines.js mos d27 DESKTOP-XYZ  delete these machines
//
// Uses the same config + adapters as server.js, so it works against whichever
// DB_PROVIDER / STORAGE_PROVIDER .env selects. Blobs are removed first: if one
// fails the row stays, so nothing is ever lost without a trace.
const CFG = require('./config');
const { createDatastore } = require('./lib/db');
const { createStorage, storageFor } = require('./lib/storage');

function parseArgs(argv) {
  const out = { dryRun: false, help: false, machines: [] };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--dry-run') out.dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true;
    else out.machines.push(argv[i]);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.help) {
    console.log('Usage: node dashboard/purge-machines.js [--dry-run] <machine name> [more names...]');
    process.exit(0);
  }

  const db = await createDatastore(CFG).init();
  const storage = createStorage(CFG);
  console.log(`[DB] ${db.name}   [Storage] ${storage.name}${storage.ready === false ? ' (NOT READY)' : ''}`);

  if (!args.machines.length) {
    const heartbeats = await db.listHeartbeats();
    console.log(`${heartbeats.length} machine(s):`);
    for (const h of heartbeats) {
      console.log(`  ${h.machine_name}  (${h.ip || 'no ip'}, agent ${h.agent_version || '?'}, last seen ${h.last_seen || 'never'})`);
    }
    console.log('\nRe-run with the names to delete (add --dry-run to see the counts first).');
    await db.close();
    return;
  }

  for (const name of args.machines) {
    if (args.dryRun) {
      const rows = await db.listApplications({ machineName: name, raw: true });
      const shots = await db.listScreenshots({ machineName: name, limit: 1000000 });
      console.log(`[dry run] ${name}: ${rows.length} application row(s), ${shots.length} screenshot(s) - nothing deleted`);
      continue;
    }
    const result = await db.deleteMachine(name);
    let blobsRemoved = 0;
    for (const ref of result.staleScreenshots || []) {
      try {
        await storageFor(CFG, ref?.provider).remove(ref);
        blobsRemoved++;
      } catch (e) {
        console.warn(`  blob not removed for ${name}: ${e.message}`);
      }
    }
    console.log(`Removed ${name}: ${result.rows} row(s), ${result.staleScreenshots.length} screenshot(s), ${blobsRemoved} blob(s)`);
  }

  if (!args.dryRun) {
    const left = await db.listHeartbeats();
    console.log(`Remaining machines: ${left.length}`);
  }

  await db.close();
}

main().catch((e) => {
  console.error('purge-machines failed:', e.message);
  process.exit(1);
});
