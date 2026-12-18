/**
 * Exit codes the bot child uses to tell the supervisor WHY it stopped.
 *
 * The supervisor watches the child's exit code and treats these as deliberate
 * stops (not crashes): it journals them and, in LIVE, runs the audited exit
 * path (remove 100% + claim fee + close position).
 *
 *   42 = fast stop   - the price collapsed while we held the token
 *   43 = rent refuse - a rebalance would have had to create a new bin array,
 *                       and bin-array rent is NOT refundable for a normal LP
 *                       (verified on-chain: close_bin_array requires the pool
 *                       admin, error 6015 InvalidAdmin), so we refuse to pay
 *                       it and close instead.
 */
const FAST_STOP_EXIT_CODE = 42;
const RENT_REFUSE_EXIT_CODE = 43;

module.exports = { FAST_STOP_EXIT_CODE, RENT_REFUSE_EXIT_CODE };
