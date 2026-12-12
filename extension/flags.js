// Single source of truth for the checklist, shared by the extension (instant
// preliminary score) and the server (model prompt + final score).
//   description: what the model looks for
//   plain:       what we show the user (fixed text, so the model doesn't have to write it)
//   pattern:     keyword heuristic for the instant preliminary pass
export const FLAGS = [
  { id: "forced_arbitration", label: "Forced arbitration", weight: 15,
    description: "Disputes must go to binding arbitration instead of court.",
    plain: "You can't take them to court; disputes go to a private arbitrator.",
    pattern: /binding arbitration|individual(ly)? arbitrat|arbitrat\w*.{0,60}(any|all) (dispute|claim)|(dispute|claim)s?.{0,60}resolved.{0,40}arbitration/i },
  { id: "class_action_waiver", label: "Class action waiver", weight: 10,
    description: "User gives up the right to join a class action or class arbitration.",
    plain: "You can't join with other users to sue them as a group.",
    pattern: /class action waiver|waive.{0,80}class|class[- ](action|wide).{0,80}(waive|not permitted|prohibited|may not)|not (as a )?(plaintiff|class member) in any (purported )?class/i },
  { id: "data_selling_sharing", label: "Sells or shares your data", weight: 15,
    description: "Personal data is sold, rented, or shared with third parties for advertising, marketing, or their own purposes (not just service providers acting on the company's behalf).",
    plain: "Your personal data may be sold or shared with other companies, e.g. for ads.",
    pattern: /sell.{0,30}personal (data|information)|sale of (your )?personal|share.{0,80}(advertis|marketing) partners|third[- ]part(y|ies).{0,60}(advertis|marketing) purposes/i },
  { id: "broad_content_license", label: "Broad license to your content", weight: 10,
    description: "Company gets a broad (e.g. worldwide, perpetual, irrevocable, sublicensable) license to content the user uploads.",
    plain: "They get wide rights to use, copy and share anything you upload.",
    pattern: /(worldwide|perpetual|irrevocable|sub-?licensable).{0,100}licen[cs]e|licen[cs]e.{0,100}(worldwide|perpetual|irrevocable|sub-?licensable)/i },
  { id: "ai_training", label: "Your content used for AI training", weight: 8,
    description: "User content or data may be used to train AI or machine-learning models.",
    plain: "What you post or do may be used to train their AI.",
    pattern: /(train|training|develop|improve).{0,60}(machine[- ]learning|artificial intelligence|\bAI\b|generative)/i },
  { id: "hard_cancellation", label: "Hard to cancel", weight: 10,
    description: "Cancellation requires unusual steps (phone call, written letter, long notice period) or cancellation fees.",
    plain: "Cancelling takes extra steps, notice periods or fees.",
    pattern: /cancel.{0,100}(by (tele)?phone|in writing|written notice|cancellation fee|early termination fee|\d+ days'? (prior )?notice)/i },
  { id: "auto_renewal", label: "Auto-renewal", weight: 8,
    description: "Subscriptions or paid plans renew and charge automatically unless cancelled.",
    plain: "It keeps charging you automatically until you cancel.",
    pattern: /auto(matically)?[- ]?renew|renew(s|ed)? automatically|recurring (billing|charge|payment)|charged? (on a )?recurring/i },
  { id: "unilateral_changes", label: "Can change terms without notice", weight: 8,
    description: "Company can change the terms at any time without directly notifying the user (e.g. continued use counts as acceptance).",
    plain: "They can change the rules whenever they want; using the service means you agree.",
    pattern: /(modify|change|amend|update|revise).{0,80}(these terms|this agreement|terms of (use|service)).{0,80}(at any time|sole discretion|without (prior )?notice)|continued use.{0,80}(constitutes|means|signifies|deemed).{0,40}accept/i },
  { id: "data_retention_after_deletion", label: "Keeps data after account deletion", weight: 7,
    description: "Company keeps user data after the account is deleted, beyond narrow legal requirements, or keeps it indefinitely.",
    plain: "Deleting your account doesn't necessarily delete your data.",
    pattern: /(retain|keep|store|preserve).{0,100}(after|following|even if).{0,50}(delet|terminat|clos)|(backup|archiv)\w*.{0,60}(retain|remain)|indefinitely/i },
  { id: "nonrefundable_fees", label: "Non-refundable charges", weight: 6,
    description: "Payments are non-refundable, including partial periods, or there are extra fees or penalties.",
    plain: "Payments generally can't be refunded, even for unused time.",
    pattern: /non-?refundable|no refunds?\b|(will|shall) not (be )?refund|not entitled to (a )?refund|no (refunds or )?credits for/i },
  { id: "termination_at_will", label: "Can end your account at any time", weight: 5,
    description: "Company can suspend or terminate the account at any time, for any or no reason, possibly without notice.",
    plain: "They can shut down your account at any time, for any reason.",
    pattern: /(suspend|terminate|disable).{0,100}(at any time|for any (or no )?reason|without (prior )?notice|sole discretion)/i },
];

const TOTAL_WEIGHT = FLAGS.reduce((s, f) => s + f.weight, 0);

export function computeScore(presentIds) {
  const points = FLAGS.filter((f) => presentIds.has(f.id)).reduce((s, f) => s + f.weight, 0);
  const score = Math.round((100 * points) / TOTAL_WEIGHT);
  const rating = score < 15 ? "Low concern" : score < 35 ? "Some concerns" : score < 60 ? "Concerning" : "Predatory";
  return { score, rating };
}

// Instant keyword pass. Returns flags with the matching sentence as a candidate
// quote. Rough: it can miss clauses and match clauses that say the opposite.
export function quickScan(text) {
  const sentences = text.replace(/\s+/g, " ").split(/(?<=[.;!?])\s+(?=[A-Z(“"])/);
  const found = [];
  for (const f of FLAGS) {
    const s = sentences.find((x) => x.length < 1200 && f.pattern.test(x));
    if (s) found.push({ id: f.id, label: f.label, weight: f.weight, plain: f.plain, quote: s.length > 300 ? s.slice(0, 297) + "…" : s });
  }
  found.sort((a, b) => b.weight - a.weight);
  return { ...computeScore(new Set(found.map((f) => f.id))), flags: found };
}
