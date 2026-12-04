// SPDX-License-Identifier: MIT
// Decode fixtures/plain.o4d with the browser decoder and compare it with expected.json.
//
//   node o4d/js/check.mjs
//
// Needs Node 18 or later. Only plain.o4d is checked: motion.o4d uses xz
// streams, which the browser decoder does not read.

import { readFile } from "node:fs/promises";
import { TrackFile, fileSpaceSample } from "../../decode.js";

const fixtures = new URL("../fixtures/", import.meta.url);
const expected = JSON.parse(await readFile(new URL("expected.json", fixtures), "utf8"));
const track = new TrackFile(new Uint8Array(await readFile(new URL("plain.o4d", fixtures))));

let worst = { position: 0, rotation: 0, opacity: 0, color: 0 };
for (const [number, want] of expected.plain.windows.entries()) {
  const prepared = await track.prepare(number);
  if (prepared.slots !== want.slots || prepared.states !== want.states) throw new Error("window shape differs");
  for (let n = 0; n < want.slots; n++) {
    if (prepared.first[n] !== want.first[n] || prepared.last[n] !== want.last[n]) throw new Error("lifetime differs");
    for (let axis = 0; axis < 3; axis++) {
      const scale = prepared.scale[n * 3 + axis];
      if (Math.abs(scale - want.scale[n][axis]) > 1e-6 * want.scale[n][axis] + 1e-9) throw new Error("scale differs");
    }
  }
  for (let state = 0; state < want.states; state++) {
    const got = fileSpaceSample(track, prepared, state);
    for (let n = 0; n < want.slots; n++) {
      const row = want.tracks[state][n];
      for (let axis = 0; axis < 3; axis++) {
        worst.position = Math.max(worst.position, Math.abs(got.pos[n * 3 + axis] - row[axis]));
        worst.color = Math.max(worst.color, Math.abs(got.rgba[n * 4 + axis] / 255 - row[8 + axis]));
      }
      // q and -q are the same rotation.
      let dot = 0;
      for (let axis = 0; axis < 4; axis++) dot += got.quat[n * 4 + axis] * row[3 + axis];
      worst.rotation = Math.max(worst.rotation, 1 - Math.abs(dot));
      worst.opacity = Math.max(worst.opacity, Math.abs(got.rgba[n * 4 + 3] / 255 - row[7]));
    }
  }
}

// Positions are float32; colour and opacity are rounded to 8 bits.
const limit = { position: 1e-5, rotation: 1e-5, opacity: 0.5 / 255 + 1e-6, color: 0.5 / 255 + 1e-6 };
for (const name of Object.keys(worst)) {
  if (worst[name] > limit[name]) throw new Error(`${name} is off by ${worst[name]}`);
}
console.log("plain.o4d  ok", worst);
