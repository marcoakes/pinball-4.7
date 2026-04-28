# Pinball

A single-static-page pinball table — vector graphics on `<canvas>`, vanilla
JavaScript, from-scratch 2D physics. No frameworks, no bundler, no assets.

**Play it:** https://marcoakes.github.io/pinball-4.7/

## Controls

| Key                          | Action                              |
| ---------------------------- | ----------------------------------- |
| `Z` or `Left arrow`          | Left flipper                        |
| `/` or `Right arrow`         | Right flipper                       |
| `Space` or `Down arrow`      | Plunger — **hold to charge, release to fire** |
| `Shift`                      | Nudge (small one-shot impulse)      |
| `R`                          | Restart on game-over screen         |

## Physics approach (and why)

Implemented from scratch following Matthias Müller's
[segment / capsule pinball model](https://matthias-research.github.io/pages/tenMinutePhysics/04-pinball.html),
because the pinball world is dominated by circles and capsules and the
math is short, fast, and easy to debug. A library (Planck/Box2D) was on
the table but rejected — the ~200 KB CDN payload buys constraint solvers
this game does not need.

**Tunneling mitigations** (lifted from Erin Catto's GDC 2013 CCD talk —
substep + cap + thicken):

- **Sub-stepping**: 8 physics steps per render frame. At 60 fps with the
  ball capped at ~1450 px/s, that's at most ~3 px of motion per substep,
  well below the ball radius (10 px) so the ball cannot pass through any
  wall in a single step.
- **Velocity cap** on the ball, applied after every impulse (bumper kick,
  flipper, slingshot). Bounds the worst-case substep distance.
- **Thickened collision geometry** — every wall is a capsule (segment +
  thickness ≥ 5 px). Bumpers are large circles. There is no infinitely
  thin geometry anywhere on the playfield.

**Flipper model** (informed by Visual Pinball Engine's
[flipper feel parameters](https://docs.visualpinball.org/creators-guide/manual/mechanisms/flippers.html)):

- Real rotating capsule with a pivot, an angle, and an angular velocity —
  *not* a swept sprite. Pressing the flipper button applies a strong
  solenoid torque toward the up-stop; releasing applies a weak return
  torque (~1/8 the press torque, matching the mid-90s VPE return ratio).
  Hard angular stops at both ends absorb energy on contact.
- Ball impact uses tangential contact-point velocity (`ω × r`): a hit at
  the tip where `r` is large carries far more momentum than a hit near
  the pivot, so tip shots fly faster. Reflection is computed in the
  flipper's frame and the contact-point velocity is added back.

**Bumpers** apply a bounded impulse on top of the elastic reflection so a
ball-on-bumper exchange cannot exceed the velocity cap, preventing the
runaway ricochet that bumper-on-bumper chains can cause.

**Walls** all have restitution < 1 so the ball loses energy on each
bounce; the ball also has mild linear damping to simulate rolling
friction.

## Table content

- Plunger lane (right), with a chargeable spring launcher.
- Two flippers flanking a central drain.
- Three pop bumpers in the upper playfield.
- One slingshot per side above each flipper.
- Left orbit lane that routes the ball back to the top of the table
  (scores **ORBIT** when shot through).
- Three drop-targets — clear the bank to score 5,000 and start
  **2X SCORING** for 15 seconds.
- Outlanes and inlanes flanking each flipper.

## Game state

3 balls per game. After a drain there's a brief delay, then the next
ball auto-loads at the plunger. A title screen, in-game HUD (score, ball
number, mode + timer), and a game-over screen with restart-without-reload.

High score is persisted to `localStorage`.

## Files

- `index.html` — single canvas + script tag
- `style.css`  — full-bleed dark backdrop
- `game.js`    — physics, geometry, rendering, audio, state machine

No dependencies. Open `index.html` in a browser, or serve the folder as
a static site.
