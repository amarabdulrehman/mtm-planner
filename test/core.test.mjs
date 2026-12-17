// Tests for the plain-code core: fact store, timeline, planner and validator.
// No model calls and no API key needed: run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyStore, applyMessage, get, allowedRoles, normItem } from "../src/facts.mjs";
import { buildTimeline, toMin } from "../src/schedule.mjs";
import { buildPlan } from "../src/planner.mjs";
import { validate } from "../src/validate.mjs";

let ids = 0;
const msg = (role, facts, extra = {}) => ({
  id: ++ids, sender: extra.sender ?? role, role, date: extra.date ?? null, facts, constraints: extra.constraints ?? [],
});
const f = (k, v, item = null, op) => ({ k, v, item, ...(op ? { op } : {}) });

// A complete, realistic message pack: 120 students in teams of 4, 4 hours, Rs 400,000.
function fullStore() {
  const s = emptyStore();
  applyMessage(s, msg("organizer", [
    f("event.students", 120), f("event.team_size", 4), f("event.hours", 4), f("event.staff", 6),
    f("budget.total", 400000),
  ], { date: "2026-11-10" }));
  applyMessage(s, msg("venue", [
    f("venue.option", { capacity: 100, price: 20000 }, "Hall 1"),
    f("venue.option", { capacity: 180, price: 40000 }, "Hall 2"),
    f("venue.option", { capacity: 300, price: 90000 }, "Auditorium"),
  ], { date: "2026-11-10" }));
  applyMessage(s, msg("caterer", [
    f("food.option", { price_per_head: 1200, default: true }, "Standard box"),
    f("food.option", { price_per_head: 800 }, "Budget box"),
  ], { date: "2026-11-10" }));
  applyMessage(s, msg("judging", [
    f("judging.available", 15), f("judging.minutes_per_team", 20), f("judging.max_teams_per_judge", 4), f("judging.fee", 5000),
  ], { date: "2026-11-10" }));
  return s;
}

// ---------- fact store

test("only a sender with authority can set a figure", () => {
  const s = emptyStore();
  const r = applyMessage(s, msg("caterer", [f("budget.total", 999999)]));
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /no authority/);
  assert.equal(get(s, "budget.total"), undefined);
  assert.deepEqual(allowedRoles("food.quantity"), ["organizer"]);
  assert.equal(allowedRoles("budget.request"), null); // anyone may ask for money
});

test("the newest message wins and the older one is kept as history", () => {
  const s = emptyStore();
  applyMessage(s, msg("organizer", [f("event.students", 100)], { date: "2026-11-01" }));
  const r = applyMessage(s, msg("organizer", [f("event.students", 120)], { date: "2026-11-05" }));
  assert.equal(r.superseded.length, 1);
  assert.equal(get(s, "event.students").v, 120);
  assert.equal(s.entries.length, 2);
});

test("an older message arriving late does not overwrite a newer figure", () => {
  const s = emptyStore();
  applyMessage(s, msg("organizer", [f("budget.total", 400000)], { date: "2026-11-05" }));
  const r = applyMessage(s, msg("organizer", [f("budget.total", 300000)], { date: "2026-11-01" }));
  assert.equal(r.outdated.length, 1);
  assert.equal(get(s, "budget.total").v, 400000);
});

test("money with no believable unit is rejected, percentages are allowed for food costs", () => {
  const s = emptyStore();
  const bad = applyMessage(s, msg("caterer", [f("food.fixed_cost", 6, "printing")]));
  assert.match(bad.rejected[0].reason, /no clear unit/);
  const pct = applyMessage(s, msg("caterer", [f("food.fixed_cost", "10%", "service charge")]));
  assert.equal(pct.accepted.length, 1);
  const tooBig = applyMessage(s, msg("caterer", [f("food.fixed_cost", "150%", "tax")]));
  assert.match(tooBig.rejected[0].reason, /not believable/);
});

test("unknown figures and negative numbers are rejected", () => {
  const s = emptyStore();
  const r = applyMessage(s, msg("organizer", [f("event.mascots", 3), f("event.students", -5)]));
  assert.equal(r.accepted.length, 0);
  assert.equal(r.rejected.length, 2);
});

test("'add' increments the current figure and grouped staff counts are summed", () => {
  const s = emptyStore();
  applyMessage(s, msg("organizer", [f("event.staff", 12, "volunteers"), f("event.staff", 3, "organisers")]));
  assert.equal(get(s, "event.staff").v, 15);
  applyMessage(s, msg("organizer", [f("event.staff", 8, null, "add")]));
  assert.equal(get(s, "event.staff").v, 23);
});

test("item names are matched loosely (same venue, different wording)", () => {
  assert.equal(normItem("Hall-2 charges (Rs)"), "hall 2");
  const s = emptyStore();
  applyMessage(s, msg("venue", [f("venue.option", { capacity: 180, price: 40000 }, "Hall 2")]));
  applyMessage(s, msg("venue", [f("venue.option", { capacity: 180, price: 45000 }, "hall 2 charges")]));
  const halls = get(s, "venue.option");
  assert.equal(halls.length, 1);
  assert.equal(halls[0].v.price, 45000);
});

// ---------- timeline

test("toMin parses clock times", () => {
  assert.equal(toMin("09:30"), 570);
  assert.equal(toMin("9.05"), 545);
  assert.equal(toMin("soon"), null);
});

const baseTimeline = (extra = {}) => buildTimeline({
  start: null, end: null, totalMin: 240,
  opening: { name: "Opening", minutes: 15 }, closing: { name: "Closing", minutes: 15 },
  lunch: { name: "Lunch", minutes: 30 }, middle: [{ name: "Prayer break", minutes: 20 }],
  judging: { name: "Judging", minutes: 80 }, ...extra,
});

test("every minute is used exactly once, with no overlaps", () => {
  const tl = baseTimeline();
  const sum = tl.blocks.reduce((t, b) => t + b.minutes, 0);
  assert.equal(sum, 240);
  assert.equal(tl.overlaps, false);
  assert.equal(tl.judgingMinutes, 80);
  assert.equal(tl.buildMinutes, 240 - 15 - 15 - 30 - 20 - 80);
  assert.equal(tl.blocks[0].name, "Opening");
  assert.equal(tl.blocks.at(-1).name, "Closing");
});

test("a block with a stated clock time is placed exactly there", () => {
  const tl = buildTimeline({
    start: "09:00", end: "13:00",
    fixed: [{ name: "Chief guest visit", start: "11:00", end: "11:20" }],
    opening: { name: "Opening", minutes: 15 }, closing: { name: "Closing", minutes: 15 },
    lunch: { name: "Lunch", minutes: 30 }, judging: { name: "Judging", minutes: 60 },
  });
  const visit = tl.blocks.find((b) => b.name === "Chief guest visit");
  assert.equal(visit.start, "11:00");
  assert.equal(visit.end, "11:20");
  assert.equal(tl.overlaps, false);
  assert.equal(tl.blocks.reduce((t, b) => t + b.minutes, 0), 240);
});

test("a fixed block outside the event is reported, not silently dropped", () => {
  const tl = buildTimeline({
    start: "09:00", end: "13:00",
    fixed: [{ name: "Late talk", start: "14:00", minutes: 30 }],
    judging: { name: "Judging", minutes: 60 },
  });
  assert.equal(tl.unplaced.length, 1);
  assert.match(tl.unplaced[0], /outside the event/);
});

// ---------- planner + validator

test("a complete pack produces a plan that passes all 7 checks", () => {
  const plan = buildPlan(fullStore());
  const v = validate(plan);
  assert.equal(v.checks.length, 7);
  assert.ok(v.ok, v.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("\n"));
  assert.equal(plan.event.teams, 30);
  assert.equal(plan.judging.judgesNeeded, 8); // 30 teams / 4 per judge
  // headcount = students + staff + judges on site
  assert.equal(plan.event.headcount, 120 + 6 + 8);
  assert.equal(plan.venue.name, "Hall 2"); // cheapest venue that fits 134 people
  assert.equal(plan.food.quantity, plan.event.headcount); // everyone is fed
  assert.equal(plan.budget.spent, plan.budget.lines.reduce((t, l) => t + l.amount, 0));
});

test("the planner falls back to cheaper food only when the budget forces it", () => {
  const s = fullStore();
  applyMessage(s, msg("organizer", [f("budget.total", 220000)], { date: "2026-11-12" }));
  const plan = buildPlan(s);
  assert.equal(plan.food.option, "Budget box");
  assert.ok(plan.assumptions.some((a) => /Budget box/.test(a)));
  assert.ok(validate(plan).ok);
});

test("an impossible budget fails the budget check instead of hiding it", () => {
  const s = fullStore();
  applyMessage(s, msg("organizer", [f("budget.total", 50000)], { date: "2026-11-12" }));
  const v = validate(buildPlan(s));
  assert.equal(v.ok, false);
  assert.equal(v.checks.find((c) => c.name === "Within budget").ok, false);
});

test("too few judges fails the judges check", () => {
  const s = fullStore();
  applyMessage(s, msg("judging", [f("judging.available", 3)], { date: "2026-11-12" }));
  const v = validate(buildPlan(s));
  assert.equal(v.checks.find((c) => c.name === "Enough judges").ok, false);
});

test("missing figures are named in the first check", () => {
  const s = emptyStore();
  applyMessage(s, msg("organizer", [f("event.students", 120)]));
  const v = validate(buildPlan(s));
  const first = v.checks.find((c) => c.name === "Figures complete");
  assert.equal(first.ok, false);
  assert.match(first.detail, /event length/);
  assert.match(first.detail, /budget/);
});
