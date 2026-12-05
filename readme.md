# Tamagotchi

A 3D virtual pet game built with Three.js.

## Setup
```bash
npm install
npm run dev
```

## How to Play
1. Click **Deploy Egg** to hatch your pet
2. Choose a mode: **Feed**, **Play**, or **Clean**
3. Click **Do Action** to interact
4. Watch the battery level—keep it charged!
5. Click **Reset Pet** if your pet powers down (also works mid-hatch to cancel incubation and restore a fresh egg)

## Verification
```bash
npm install
npm run verify   # headless checks: palette order, waste recycling, hatch race
npm run build    # bundling sanity check
```
`scripts/verify.mjs` prints the palette assignment order (traversal order, cyclic),
proves waste materials are released on clean/reset/death while the shared
geometry is disposed exactly once on controller teardown, and simulates
reset/re-deploy during the hatch animation to show no duplicate robots or
leaked box materials.

Manual check: `npm run dev`, then deploy the egg and hit **Reset Pet** before
the hatch animation ends — a fresh egg reappears, no robot spawns, and the
next deploy hatches normally. Waste (icosahedra) reappears after resets.

## Credits
- Robot model by [Tomás Laulhé](https://www.patreon.com/quaternius), modified by [Don McCurdy](https://donmccurdy.com/). CC0.
- Built with [three.js](https://threejs.org).