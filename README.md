# AussieTally public result archive

Each release lists exact fingerprints of public result files. The files include counts for each answer and publishable groups. Individual votes, identifiers, phone numbers and internal research are excluded.

## Check the history without AussieTally

1. Download the repository and open its folder. With Node 20 or newer run `node verify.mjs`. No account or package installation is needed. This checks the files and arithmetic for each linked release back to the first checkpoint. It also compares the listed proof files with their fingerprints. Step 4 checks the timestamps themselves. Older unlinked files are outside that check.
2. Keep the `checkpoint.sha256` from `manifest.json` somewhere you control. Later run `node verify.mjs YOUR_SAVED_HASH` to check the current history still includes that release. Keep copies of the files too. A publisher could otherwise replace or truncate the history.
3. To check an individual file, calculate `shasum -a 256 path/to/file.json` and compare with its entry in `checkpoints/HASH.json`. Hash the original bytes, including any whitespace. The checkpoint file itself must hash to HASH.
4. For independent timing evidence, use [OpenTimestamps](https://github.com/opentimestamps/opentimestamps-client) and a synced Bitcoin Core node. Run `ots verify checkpoints/HASH.json.ots` beside the matching release file. A successful proof establishes that a copy with this fingerprint existed by the indicated block. Pending proofs may need to be downloaded again after confirmation.

AussieTally runs this archive. Independent checks can establish that a saved file matches a past release. They cannot establish who voted, whether all votes were genuine or whether a vote was omitted before publication. Public files do not allow a recount of individual votes.

## Publisher operation

The daily job reads the latest available snapshot for each public question with a read-only public key. A missed job can leave a gap. Versions 3 and 4 cover Yes/No and pick-one results. New version 5 snapshots include the outcome of an internal check matching votes to distinct verified accounts. The publisher refuses mismatched accounts, failed totals, invalid data and small groups. Historical snapshot and checkpoint files are never overwritten. Each distinct release includes the SHA-256 of its predecessor.

The original three rehearsal questions remain in the archive for historical reference. The publisher skips them before downloading snapshots, even if the database later generates new files for them. It also skips the launch test slug and any additional comma-separated question IDs in `SNAPSHOT_EXCLUDED_ISSUES`. Invalid IDs stop publication. Use a fresh question ID for launch.

Until there is an eligible public question, a run leaves the original manifest unchanged and creates no checkpoint or timestamp. An eligible question without a first snapshot, or an empty batch after publication has started, requires investigation.

The workflow stamps one release file per batch and retries pending proofs on subsequent runs. It sends only the OpenTimestamps commitment to the calendar services. A confirmed status requires checking the proof against a Bitcoin block header agreed on by Blockstream and mempool.space. Readers can independently check with their own node. A pending proof is not a confirmation. If the publisher fails, check the logs and rerun before relying on current data.


## While a new release is pending

The manifest keeps the latest release in `checkpoint` and the closest earlier confirmed release in `previous_confirmed` when one exists. The publisher refreshes this reference after each timestamp check, including late confirmations. Both are references to immutable release files.

The app follows the previous links, compares the exact archived files with the database and checks the published proof fingerprints. It relies on the publisher for the block check. A matching version 5 result can stay confirmed while an identical release waits. Added votes stay pending. A conflicting count or changed file blocks confirmation. If checking would require more than eight releases or exceed the archive request timeout, the app withholds confirmation. Inspect the publication and timestamp jobs if this persists.
