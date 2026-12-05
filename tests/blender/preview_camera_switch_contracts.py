# SPDX-FileCopyrightText: 2026 LichtFeld Studio Authors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Rapid camera switching, ownership/leak accounting and preview lifecycle.

Drives the real cooperative update chain inside Blender (background or GUI):
tight coalesced bursts, pointer-level camera/data release, mid-scan close and
source deletion, exclusion count/list refresh, the MIN_VIEWS panel gate and
the single test-render camera/format binding with mocked worker launch.

Run: blender --background --factory-startup --python-exit-code 1 \
  --python tests/blender/preview_camera_switch_contracts.py -- <scratch-dir>
"""
import sys
import tempfile
import traceback
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
if '--' in sys.argv:
    SCRATCH = Path(sys.argv[sys.argv.index('--') + 1]).resolve()
else:
    SCRATCH = Path(tempfile.gettempdir()) / 'lichtfeld-preview-switch-contracts'
SCRATCH.mkdir(parents=True, exist_ok=True)
WHEEL = ROOT / 'lichtfeld_training' / 'wheels' / 'lichtfeld_training_protocol-0.1.2-py3-none-any.whl'
sys.path.insert(0, str(ROOT))
if WHEEL.is_file():
    sys.path.insert(0, str(WHEEL))

import bpy  # noqa: E402
import numpy as np  # noqa: E402

bpy.ops.preferences.addon_enable(module='lichtfeld_training')
import lichtfeld_training as ext  # noqa: E402
from lichtfeld_training import capture_preview as cp  # noqa: E402
from lichtfeld_training import capture_settings as cs  # noqa: E402
from lichtfeld_training import preflight  # noqa: E402

FAILS = []


def check(cond, msg):
    print(('PREVIEW_SWITCH_OK   ' if cond else 'PREVIEW_SWITCH_FAIL ') + msg, flush=True)
    if not cond:
        FAILS.append(msg)


def note(msg):
    print('PREVIEW_SWITCH_NOTE ' + msg, flush=True)


def run_gen(gen):
    while True:
        try:
            next(gen)
        except StopIteration as done:
            return done.value


def pump(max_ticks=4000):
    """Drive the UI action queue until no framing action/token remains."""
    ticks = 0
    while cp._pending or ext.ui_runtime._actions:
        ext.ui_runtime.tick()
        ticks += 1
        if ticks > max_ticks:
            raise RuntimeError('pump did not converge after %d ticks; pending=%r actions=%d'
                               % (ticks, dict(cp._pending), len(ext.ui_runtime._actions)))
    return ticks


def pump_until(predicate, max_ticks=4000):
    ticks = 0
    while not predicate():
        ext.ui_runtime.tick()
        ticks += 1
        if ticks > max_ticks:
            raise RuntimeError('pump_until timeout')
    return ticks


def global_owned():
    return [o for o in bpy.data.objects if o.type == 'CAMERA' and o.get(cp.CAMERA) is True]


def pose_objects():
    return [o for o in bpy.data.objects if o.type == 'CAMERA' and ' capture pose' in o.name]


def canonical_pose_objects():
    return [o for o in bpy.data.objects if o.type == 'CAMERA' and o.name.endswith(' capture pose')]


def mat_diff(a, b):
    return float(np.max(np.abs(np.asarray(a, dtype=float) - np.asarray(b, dtype=float))))


def ptrs(collection):
    return {item.as_pointer() for item in collection}


def invariant(label, base_counts):
    owned = global_owned()
    check(len(owned) == 1, f'{label}: exactly one globally owned camera object (got {len(owned)})')
    check(len(pose_objects()) == 1, f'{label}: exactly one capture-pose object (got {len(pose_objects())})')
    check(len(canonical_pose_objects()) == 1,
          f'{label}: owned copy keeps the canonical "… capture pose" name (got {[o.name for o in pose_objects()]})')
    check((len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras)) == base_counts,
          f'{label}: datablock counts stable {base_counts} -> '
          f'{(len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras))}')
    orphan = [d.name for d in bpy.data.cameras if d.users == 0]
    check(not orphan, f'{label}: no zero-user camera datablocks {orphan}')
    return owned[0] if owned else None


def make_camera_collection(scene, name, n, lens0=35):
    coll = bpy.data.collections.new(name)
    scene.collection.children.link(coll)
    cams = []
    for i in range(1, n + 1):
        data = bpy.data.cameras.new(f'{name}_Cam{i:02d}')
        obj = bpy.data.objects.new(f'{name}_Cam{i:02d}', data)
        coll.objects.link(obj)
        obj.location = (float(i) * 3.0 - 7.5, -6.0, 2.0)
        obj.rotation_euler = (-obj.location).to_track_quat('-Z', 'Y').to_euler()
        data.lens = lens0 + i
        cams.append(obj)
    return coll, cams


window = bpy.context.window
area = next((a for a in window.screen.areas if a.type == 'VIEW_3D'), None)
check(area is not None, 'background factory screen exposes a VIEW_3D area')

# ---------------------------------------------------------------------------
# Scenario A1/A2: sequential switches with full drain + pointer-level release
# ---------------------------------------------------------------------------
source = bpy.context.scene
s = source.lichtfeld_training
s.scope = 'SCENE'
coll, cams = make_camera_collection(source, 'Acc', 6)
source.camera = cams[0]
s.camera_collection = coll
s.capture_preview_index = 1
source.render.resolution_x = 1234
source.render.resolution_y = 567
source.render.resolution_percentage = 100
source.render.pixel_aspect_x = 1.0
source.render.pixel_aspect_y = 1.0

setup_counts = (len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras))
setup_obj_ptrs = ptrs(bpy.data.objects)
setup_cam_ptrs = ptrs(bpy.data.cameras)

try:
    opening = cp.open_steps(source, window, area)
    for _ in opening:
        pass
    preview = bpy.context.scene
    check(cp.source_scene(preview) is source, 'A0: preview linked to source')
    check(preview.name != source.name, 'A0: preview is a distinct scene')
    base_counts = (len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras))
    check(base_counts == (setup_counts[0] + 1, setup_counts[1] + 1, setup_counts[2] + 1),
          f'A0: open adds exactly one scene/object/camera-data ({base_counts} vs {setup_counts})')
    owned0 = cp.owned_camera(preview)
    check(owned0 is preview.camera and owned0.get(cp.CAMERA) is True, 'A0: preview.camera is the owned marker camera')
    check(preview['capture_camera_name'] == cams[0].name, 'A0: initial camera is Acc_Cam01')
    check((preview.render.resolution_x, preview.render.resolution_y) == (1234, 567), 'A0: initial format copied')
    check(preview.camera.data.lens == 36, f'A0: initial lens follows cam1 ({preview.camera.data.lens})')

    prev_owned_ptr = preview.camera.as_pointer()
    prev_data_ptr = preview.camera.data.as_pointer()
    for i in range(1, 25):
        idx = (i % 6) + 1
        s.capture_preview_index = idx
        pump()
        label = f'A{i}->cam{idx}'
        owned = invariant(label, base_counts)
        check(cp.owned_camera(preview) is preview.camera, f'{label}: owned camera is preview.camera')
        check(preview.get('capture_camera_index') == idx,
              f'{label}: committed index {idx} (got {preview.get("capture_camera_index")})')
        check(preview.get('capture_camera_name') == cams[idx - 1].name, f'{label}: name is last requested')
        check(abs(preview.camera.data.lens - (35 + idx)) < 1e-6,
              f'{label}: lens matches cam{idx} ({preview.camera.data.lens})')
        expected_matrix = cams[idx - 1].matrix_world
        check(mat_diff(preview.camera.matrix_world, expected_matrix) < 1e-5,
              f'{label}: pose matches source cam{idx}')
        # Pointer-level release of the previous owned object + its data.
        live_obj_ptrs = ptrs(bpy.data.objects)
        live_cam_ptrs = ptrs(bpy.data.cameras)
        if preview.camera.as_pointer() != prev_owned_ptr:
            check(prev_owned_ptr not in live_obj_ptrs, f'{label}: replaced object released from bpy.data.objects')
            check(prev_data_ptr not in live_cam_ptrs, f'{label}: replaced camera data released from bpy.data.cameras')
        prev_owned_ptr = preview.camera.as_pointer()
        prev_data_ptr = preview.camera.data.as_pointer()
    check(not cp.camera_pending(preview), 'A-loop: no pending after sequential loop')
except Exception:
    traceback.print_exc()
    check(False, 'A scenario raised')

# ---------------------------------------------------------------------------
# Scenario B: tight synchronous burst -> single coalesced update, last wins
# ---------------------------------------------------------------------------
try:
    burst = [3, 1, 6, 2, 5, 4, 6, 1, 2, 3, 4, 5]
    with patch.object(cp.capture_settings, 'copy_camera', wraps=cp.capture_settings.copy_camera) as copying:
        for idx in burst:
            s.capture_preview_index = idx
        check(cp.camera_pending(preview), 'B: burst leaves one pending token')
        pump()
        check(copying.call_count == 1, f'B: exactly one camera copy for the coalesced burst (calls={copying.call_count})')
    last = burst[-1]
    check(preview['capture_camera_index'] == last, f'B: final index is last request {last} (got {preview.get("capture_camera_index")})')
    check(preview['capture_camera_name'] == cams[last - 1].name, 'B: final camera is last requested')
    check(abs(preview.camera.data.lens - (35 + last)) < 1e-6, 'B: final optics match last request')
    check(mat_diff(preview.camera.matrix_world, cams[last - 1].matrix_world) < 1e-5, 'B: final pose matches last')
    invariant('B', base_counts)
except Exception:
    traceback.print_exc()
    check(False, 'B scenario raised')

# ---------------------------------------------------------------------------
# Scenario C: mid-scan advance, late format/optics + Apply operator coalesce
# ---------------------------------------------------------------------------
try:
    s.capture_preview_index = 1
    assert cp.camera_pending(preview)
    action = ext.ui_runtime._actions[0][0]
    next(action)  # advance exactly one cooperative step into the scan
    source.render.resolution_x = 800
    source.render.resolution_y = 600
    source.render.resolution_percentage = 100
    s.override_optics = True
    s.capture_lens = 50
    for idx in (4, 2, 5):
        s.capture_preview_index = idx
    with bpy.context.temp_override(window=window, area=area):
        res = bpy.ops.lichtfeld.capture_framing()
    check(res == {'FINISHED'}, 'C: Apply preview settings operator finishes')
    pump()
    check(preview['capture_camera_index'] == 5, f'C: last index 5 wins (got {preview.get("capture_camera_index")})')
    check((preview.render.resolution_x, preview.render.resolution_y) == (800, 600),
          f'C: preview format is the latest source format ({preview.render.resolution_x}x{preview.render.resolution_y})')
    check(preview['capture_camera_name'] == cams[4].name, 'C: camera 5 framed')
    check(preview.camera.data.lens == 50, f'C: latest optics override applied ({preview.camera.data.lens})')
    invariant('C', base_counts)
    s.override_optics = False
except Exception:
    traceback.print_exc()
    check(False, 'C scenario raised')

# ---------------------------------------------------------------------------
# Scenario D: repeated interleaved bursts with partial ticks
# ---------------------------------------------------------------------------
try:
    expected_last = None
    for round_i in range(10):
        for k in range(8):
            s.capture_preview_index = ((round_i * 3 + k) % 6) + 1
        for _ in range(2):
            ext.ui_runtime.tick()
        for k in range(8):
            idx = ((k * 2 + round_i) % 6) + 1
            s.capture_preview_index = idx
            expected_last = idx
        pump()
        invariant(f'D{round_i}', base_counts)
    check(preview['capture_camera_index'] == expected_last,
          f'D: final index matches last burst request {expected_last} (got {preview.get("capture_camera_index")})')
    check(preview['capture_camera_name'] == cams[expected_last - 1].name, 'D: final camera matches last request')
except Exception:
    traceback.print_exc()
    check(False, 'D scenario raised')

# ---------------------------------------------------------------------------
# Scenario E: close preview while an update is mid-scan / queued
# ---------------------------------------------------------------------------
dead_preview = None
try:
    s.capture_preview_index = 3
    assert cp.camera_pending(preview)
    key_e = preview.as_pointer()
    next(ext.ui_runtime._actions[0][0])  # mid-scan suspension
    dead_preview = preview
    with bpy.context.temp_override(window=window, area=area):
        res = bpy.ops.lichtfeld.close_capture_framing()
    check(res == {'FINISHED'}, 'E: close operator finishes mid-update')
    for _ in range(60):
        ext.ui_runtime.tick()
    check(bpy.context.scene == source, 'E: window returned to source')
    check(key_e not in cp._pending, 'E: pending token removed for closed preview')
    check(not any(cp.is_preview(sc) and cp.source_scene(sc) is source for sc in bpy.data.scenes),
          'E: no preview scene for source remains')
    check(len(global_owned()) == 0, 'E: no owned camera objects remain')
    check((len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras)) == setup_counts,
          f'E: all temporary datablocks released { (len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras)) } vs {setup_counts}')
    # Calling helpers on the dead scene reference must be safe.
    try:
        pend = cp.camera_pending(dead_preview)
        check(pend is False, f'E: camera_pending on removed scene returns False (got {pend})')
    except Exception as exc:
        check(False, f'E: camera_pending on removed scene raised {type(exc).__name__}: {exc}')
    try:
        check(cp.is_preview(dead_preview) is False, 'E: is_preview on removed scene returns False')
    except Exception as exc:
        check(False, f'E: is_preview on removed scene raised {type(exc).__name__}: {exc}')
    pump()
    check(True, 'E: draining stale actions completed without exception')
except Exception:
    traceback.print_exc()
    check(False, 'E scenario raised')

# ---------------------------------------------------------------------------
# Scenario E2: close with a fully queued (never started) update
# ---------------------------------------------------------------------------
try:
    opening = cp.open_steps(source, window, area)
    for _ in opening:
        pass
    preview_e2 = bpy.context.scene
    check(cp.source_scene(preview_e2) is source, 'E2: reopened preview')
    s.capture_preview_index = 5
    key_e2 = preview_e2.as_pointer()
    assert key_e2 in cp._pending and ext.ui_runtime._actions
    with bpy.context.temp_override(window=window, area=area):
        res = bpy.ops.lichtfeld.close_capture_framing()
    check(res == {'FINISHED'}, 'E2: close finishes with queued update')
    pump()
    check(key_e2 not in cp._pending, 'E2: pending cleared')
    check(len(global_owned()) == 0, 'E2: owned camera released')
    check((len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras)) == setup_counts, 'E2: counts back to setup')
except Exception:
    traceback.print_exc()
    check(False, 'E2 scenario raised')

# ---------------------------------------------------------------------------
# Scenario F: source scene deleted while update queued/running
# ---------------------------------------------------------------------------
try:
    opening = cp.open_steps(source, window, area)
    for _ in opening:
        pass
    preview_f = bpy.context.scene
    check(cp.source_scene(preview_f) is source, 'F: preview open before source deletion')
    s.capture_preview_index = 2
    key_f = preview_f.as_pointer()
    assert cp.camera_pending(preview_f)
    bpy.data.scenes.remove(source)  # preview stays the window scene
    for _ in range(30):
        ext.ui_runtime.tick()
    check(key_f not in cp._pending, 'F: queued update cleared its own key after source deletion')
    check(cp.source_scene(preview_f) is None, 'F: preview is orphaned')
    pump()
    check(True, 'F: stale update after source deletion exits without touching invalid objects')
    with bpy.context.temp_override(window=window, area=area):
        res = bpy.ops.lichtfeld.close_capture_framing()
    check(res == {'FINISHED'}, 'F: orphan close finishes')
    pump()
    check(not any(cp.is_preview(sc) for sc in bpy.data.scenes), 'F: no preview scenes remain')
except Exception:
    traceback.print_exc()
    check(False, 'F scenario raised')

# ---------------------------------------------------------------------------
# Scenario G (A4/A5): exclusion counts, synchronized list, MIN_VIEWS hint + gate
# ---------------------------------------------------------------------------
gate = bpy.data.scenes.new('Acceptance Gate Source')
window.scene = gate
bpy.context.view_layer.update()
gs = gate.lichtfeld_training
gs.scope = 'SCENE'
# A surface object is required by preflight.collect's source check.
mesh = bpy.data.meshes.new('Gate Surface Mesh')
mesh_obj = bpy.data.objects.new('Gate Surface', mesh)
gate.collection.objects.link(mesh_obj)
gcoll, gcams = make_camera_collection(gate, 'Gate', 4)
gs.camera_collection = gcoll
gs.capture_preview_index = 1
gate.render.resolution_x = 640
gate.render.resolution_y = 480
gate.render.resolution_percentage = 100
blend_path = str(SCRATCH / 'acceptance-gate.blend')
bpy.ops.wm.save_as_mainfile(filepath=blend_path)

try:
    opening = cp.open_steps(gate, window, area)
    for _ in opening:
        pass
    pv = bpy.context.scene
    check(cp.source_scene(pv) is gate, 'G: gate preview opened')
    pump()
    check(pv.get('capture_camera_count') == 4 and pv.get('capture_excluded_count') == 0,
          f'G: initial counts 4/0 (got {pv.get("capture_camera_count")}/{pv.get("capture_excluded_count")})')

    def included_names():
        gen = preflight.camera_objects(gate, gs, include_excluded=False)
        return [o.name for o in run_gen(gen)]

    check(included_names() == [c.name for c in gcams], 'G: available list starts with all 4')

    for target in (2, 3):
        gs.capture_preview_index = target
        pump()
        check(pv.get('capture_camera_index') == target, f'G: navigated to cam{target} before exclusion')
        with bpy.context.temp_override(window=window, area=area):
            r = bpy.ops.lichtfeld.toggle_capture_camera()
        check(r == {'FINISHED'}, f'G: toggle exclusion of cam{target} finishes')
        pump()
        inc = pv.get('capture_camera_count', 0) - pv.get('capture_excluded_count', 0)
        note(f'after exclude cam{target}: total={pv.get("capture_camera_count")} excluded={pv.get("capture_excluded_count")} included={inc}')
        check(pv.get('capture_excluded_count') == target - 1,
              f'G: excluded count refreshed to {target - 1} (got {pv.get("capture_excluded_count")})')
        check(pv.get('capture_camera_count') == 4, 'G: total count stays 4')

    check(gcams[1].get(preflight.CAMERA_EXCLUDED) and gcams[2].get(preflight.CAMERA_EXCLUDED),
          'G: exclusion flags live on the two source cameras')
    check(included_names() == [gcams[0].name, gcams[3].name],
          f'G: available camera list synchronized to included only ({included_names()})')
    inc = pv['capture_camera_count'] - pv['capture_excluded_count']
    check(inc == 2 and inc < cs.MIN_VIEWS, f'G: included {inc} < MIN_VIEWS {cs.MIN_VIEWS}')

    # Panel draw must surface the minimum-views hint and refreshed counts.
    class FakeLayout:
        def __init__(self):
            self.labels = []
            self.operators = []
        def box(self, *a, **k): return self
        def row(self, *a, **k): return self
        def column(self, *a, **k): return self
        def align(self, *a, **k): return self
        def split(self, *a, **k): return self
        def label(self, text='', icon=None, **k):
            self.labels.append(str(text)); return self
        def operator(self, idname, text='', **k):
            self.operators.append((idname, text)); return self
        def prop(self, *a, **k): return None
        def progress(self, *a, **k): return self
        def separator(self, *a, **k): pass
        def template_ID(self, *a, **k): pass
        def __setattr__(self, name, value):
            super().__setattr__(name, value)

    fake = FakeLayout()
    try:
        cp.draw(fake, bpy.context, gate, width=800)
        labels = fake.labels
        check(any('at least' in t and str(cs.MIN_VIEWS) in t for t in labels),
              'G: panel shows "include at least MIN_VIEWS" hint')
        check(any('2 included' in t and '2 excluded' in t for t in labels),
              'G: panel shows refreshed included/excluded counts')
        check(('lichtfeld.render_capture_test', 'Render test') in fake.operators
              or any(op == 'lichtfeld.render_capture_test' for op, _ in fake.operators),
              'G: Render test action still present in preview panel')
        print('PREVIEW_SWITCH_G_LABELS ' + ' | '.join(t for t in labels if 'camera' in t.lower() or 'Include' in t or 'included' in t.lower()), flush=True)
    except Exception:
        traceback.print_exc()
        check(False, 'G: cp.draw with fake layout executed')

    # The full dataset capture gate must report the MIN_VIEWS error and block.
    with bpy.context.temp_override(scene=gate, view_layer=gate.view_layers[0]):
        ready = run_gen(preflight.collect(bpy.context, capture_only=True, single_render=False))
    errors = ' '.join(ready['errors'])
    note('collect errors: ' + errors)
    check(any(str(cs.MIN_VIEWS) in e and 'views' in e.lower() for e in ready['errors']),
          'G: full capture blocked with MIN_VIEWS error')

    # The single test render remains intentionally available for one view.
    poll_ok = cp.LF_OT_render_capture_test.poll(bpy.context)
    check(poll_ok is True, f'G: single Render test poll stays available in low-count state (got {poll_ok})')
except Exception:
    traceback.print_exc()
    check(False, 'G scenario raised')

# ---------------------------------------------------------------------------
# Scenario A6 (contract level): test job binds current preview camera+format;
# generator cleanup on cancel / failure leaves flags and scenes consistent.
# ---------------------------------------------------------------------------
try:
    # Navigate the gate preview to cam 3 with a distinct format, then run the
    # exact pre-render cleanup the Render-test operator performs.
    gs.capture_preview_index = 3
    pump()
    pv = bpy.context.scene
    check(pv['capture_camera_name'] == gcams[2].name, 'A6: preview on gate cam3 before test')
    gate.render.resolution_x = 960
    gate.render.resolution_y = 540
    gate.render.resolution_percentage = 100
    gs.override_optics = True
    gs.capture_lens = 47
    with bpy.context.temp_override(window=window, area=area):
        bpy.ops.lichtfeld.capture_framing()
    pump()
    check((pv.render.resolution_x, pv.render.resolution_y) == (960, 540), 'A6: preview format updated to test format')
    check(pv.camera.data.lens == 47, 'A6: preview optics match test override')

    cp.cleanup()  # same call LF_OT_render_capture_test makes before saving
    check(not any(cp.is_preview(sc) for sc in bpy.data.scenes), 'A6: cleanup removed all preview scenes')
    check(bpy.context.scene == gate or cp.source_scene(bpy.context.scene) is None, 'A6: window restored to source')

    ext.preferences().jobs_directory = str(SCRATCH / 'jobs')
    ext.preferences().backend_path = ''
    with bpy.context.temp_override(scene=gate, view_layer=gate.view_layers[0], window=window):
        capture = run_gen(preflight.collect(bpy.context, capture_only=True, single_render=True))
    check(capture['cameras'] == [gcams[2].name], f'A6: single-render collect binds current preview camera ({capture["cameras"]})')
    check(capture['format']['width'] == 960 and capture['format']['height'] == 540,
          f'A6: single-render format is current source format ({capture["format"]})')
    job = ext.capture_job(bpy.context, capture)
    job.update(purpose='test_render', capture_only=True)
    job.pop('connection_directory', None)
    job.pop('dataset_root', None)
    check(job['cameras'] == [gcams[2].name], 'A6: job camera list is the current preview camera')
    check(job['capture_format']['width'] == 960 and job['capture_format']['height'] == 540,
          'A6: job capture_format matches current format')
    check(job['capture_camera'].get('lens') == 47, 'A6: job camera overrides match current settings')

    # Drive test_image_steps with the heavy launcher/finisher mocked.
    class FakeChild:
        def poll(self):
            return 0
    fake_launch = (FakeChild(), object())
    launched = {'count': 0}
    def fake_start(job):
        launched['count'] += 1
        return fake_launch
    def fake_finish_ok(launch):
        return {'state': 'completed', 'image': cs.TEST_IMAGE}

    gs.test_render_active = False
    gs.test_render_cancel = False
    gs.test_render_error = ''
    work = cp.test_image_steps(bpy.context, source=gate, window=window, area=area, framing=True)
    errors = []
    with patch.object(ext, 'start_capture_test', side_effect=fake_start), \
         patch.object(ext, 'finish_capture_test', side_effect=fake_finish_ok):
        ext.ui_runtime.schedule(work, errors.append)
        deadline_ticks = 0
        while gs.operation_busy or gs.test_render_active or ext.ui_runtime._actions:
            ext.ui_runtime.tick()
            deadline_ticks += 1
            if deadline_ticks > 3000:
                raise RuntimeError('A6 success drive did not settle')
    check(not errors, f'A6: successful mocked test run reports no errors ({errors})')
    check(not gs.test_render_active and not gs.operation_busy, 'A6: flags reset after completed test')
    check(launched['count'] == 1, 'A6: test launcher invoked once')
    # framing=True reopened the preview for the user; it must be a valid single preview.
    pv2 = bpy.context.scene
    check(cp.source_scene(pv2) is gate, 'A6: framing preview restored after test')
    pump()
    invariant('A6-restored', (len(bpy.data.scenes), len(bpy.data.objects), len(bpy.data.cameras)))
    if cp.is_preview(bpy.context.scene):
        with bpy.context.temp_override(window=window, area=area):
            close_res = bpy.ops.lichtfeld.close_capture_framing()
        check(close_res == {'FINISHED'}, 'A6: close restored preview operator finishes')
        pump()
    check(not any(cp.is_preview(sc) for sc in bpy.data.scenes), 'A6: preview closed cleanly after test')
except Exception:
    traceback.print_exc()
    check(False, 'A6-success scenario raised')

# A6 cancel-before-launch: no launcher, flags reset, no preview residue.
try:
    gs.test_render_active = True
    gs.test_render_cancel = True
    gs.test_render_error = ''
    work = cp.test_image_steps(bpy.context, source=gate, window=window, area=area, framing=True)
    errors = []
    with patch.object(ext, 'start_capture_test', side_effect=AssertionError('launcher must not run on cancel')):
        ext.ui_runtime.schedule(work, errors.append)
        for _ in range(500):
            ext.ui_runtime.tick()
            if not ext.ui_runtime._actions and not gs.test_render_active:
                break
    check(not errors, f'A6-cancel: no error callbacks ({errors})')
    check(not gs.test_render_active and not gs.test_render_cancel, 'A6-cancel: render flags cleared by finally')
    check(not any(cp.is_preview(sc) for sc in bpy.data.scenes), 'A6-cancel: no preview scene residue')
    check(len(global_owned()) == 0, 'A6-cancel: no owned camera residue')
except Exception:
    traceback.print_exc()
    check(False, 'A6-cancel scenario raised')

# A6 failure-after-launch: generator reports error, flags reset, queue drains.
try:
    gs.test_render_active = False
    gs.test_render_cancel = False
    gs.test_render_error = ''
    work = cp.test_image_steps(bpy.context, source=gate, window=window, area=area, framing=False)
    errors = []
    def fake_finish_fail(launch):
        return {'state': 'failed', 'error': 'simulated render failure'}
    with patch.object(ext, 'start_capture_test', return_value=(FakeChild(), object())), \
         patch.object(ext, 'finish_capture_test', side_effect=fake_finish_fail):
        ext.ui_runtime.schedule(work, errors.append)
        for _ in range(2000):
            ext.ui_runtime.tick()
            if not ext.ui_runtime._actions:
                break
    check(any('simulated render failure' in str(e) for e in errors), f'A6-fail: failure surfaced via callback ({errors})')
    check(not gs.test_render_active, 'A6-fail: active flag reset')
    pump()
    check(True, 'A6-fail: queue drained')
except Exception:
    traceback.print_exc()
    check(False, 'A6-fail scenario raised')

print('PREVIEW_SWITCH_SUMMARY failures=%d' % len(FAILS), flush=True)
for f in FAILS:
    print('PREVIEW_SWITCH_FAILED_ITEM ' + f, flush=True)
if FAILS:
    sys.exit(2)
print('PREVIEW_CAMERA_SWITCH_CONTRACTS_PASS', flush=True)
