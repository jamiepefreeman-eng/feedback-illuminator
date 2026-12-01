# Feedback Illuminator

Find and stop feedback, and auto-EQ a room. By Freeman Creative.

It's the anti-feedback engine from FC Theatre as its own app, plus Auto-EQ and a signal generator.
It runs on Mac and Windows and controls Behringer X32 / Midas M32 and X Air / MR consoles over the network.

## Feedback
Listens to the desk's Main L/R (X32 USB card outputs 1–2, or any audio interface) and finds ringing
frequencies with six tests: how far the peak sticks out, whether it's a pure tone, whether its pitch
holds steady, whether it's growing, how long it lasts, and whether it's our own playback.

| Mode | What it does |
|---|---|
| **Suggest** | Shows the ring. You press **Notch it** (or `N`). |
| **Live** | Notches rings itself on Main LR EQ bands 4–6 (you choose which): −3 dB first, deeper if it comes back, never below −12 dB. Live notches lift after 10 quiet minutes. |
| **Ring-out** | Before the service or show: raise the mics slowly and let it find the rings. These notches are kept. Save them under a name (**Saved ring-outs**) and load them next time. |

* **Freeze** (`F`) stops all automatic changes at once.
* **Mic change** (`M`) makes it listen harder for 3 seconds after a mic is unmuted or a scene changes.
* **Playback reference**: feed your tracks or video audio into the other input channel, and the app never mistakes them for feedback.
* **Keep** on a live notch makes it part of the ring-out.
* **Practice room**: a simulated room with real feedback, so you can learn it without touching a desk.

## Auto-EQ
Plays pink noise, white noise or a sine sweep through the system, measures it with a measurement mic,
and sets the console's EQ to match a target curve.

1. It remembers the EQ, then flattens only the bands it's allowed to use.
2. It listens to the room's background noise for 2 seconds, then plays the test signal and measures it.
   You can measure at up to 5 seats and it averages them.
3. It compares what the mic heard with what it played, and fits bells and shelves to reach the target:
   **Flat**, **House curve**, **Speech clarity** or **Warm music**. It cuts first and boosts no more than
   you allow (default +3 dB), because deep dips are usually cancellations that EQ can't fill.
4. It sends the bands to the console. **Verify** measures again with the new EQ; **Undo** puts the
   bands back exactly how they were.

It can adjust **Main LR** (bands 1–3 by default; the feedback engine keeps its own bands), any
**mix bus** (wedges, in-ears) or any **matrix** (X32/M32). Press **Esc** or **Stop** at any time and
the EQ goes back to how it was.

**Setup:** connect the computer's output into a console channel that goes to the system you're tuning.
Put a measurement mic (flat, omnidirectional) on a stand at ear height in the seats, into an audio interface.

## Signal generator
Pink, white and brown noise, a sine tone (20 Hz – 20 kHz), or a log sweep, out of any output.
It fades in so it never slams the PA, and `Esc` stops it from any screen.

## Building
Every push to `main` builds the Mac `.pkg` and Windows `-setup.exe` on GitHub and attaches them
to a Release (see `.github/workflows/build-installers.yml`). Nothing needs installing locally.
To run it locally: `npm install`, then `npm start`. Tests: `npm test`.

| File | What's in it |
|---|---|
| `src/feedback/fb-core.js` | Feedback detector and notch planner (pure maths, shared with FC Theatre) |
| `src/autoeq/autoeq-core.js` | Measurement, target curves and EQ fitting (pure maths) |
| `src/feedback/fb-ui.js`, `src/autoeq/autoeq-ui.js` | The two main screens |
| `src/sim.js` | Practice room: feedback loop + room colour |
| `src/gen.js` | Signal generator |
| `console.js` | X32 / M32 / X Air control over OSC |
