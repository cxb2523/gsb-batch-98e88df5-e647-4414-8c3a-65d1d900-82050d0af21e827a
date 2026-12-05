# SPDX-FileCopyrightText: 2026 LichtFeld Studio Authors
# SPDX-License-Identifier: GPL-3.0-or-later
from pathlib import Path
import sys, importlib
import math
import bpy
from mathutils import Vector
sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
module = 'bl_ext.user_default.lichtfeld_training' if '--installed' in sys.argv else 'lichtfeld_training'
bpy.ops.preferences.addon_enable(module=module)
ext = importlib.import_module(module)
s=bpy.context.scene.lichtfeld_training
original=bpy.data.objects['Camera'];original.keyframe_insert('location',frame=1)
action=original.animation_data.action;original_lens=original.data.lens
bpy.ops.mesh.primitive_cube_add(size=8,location=(0,0,0))
helper=bpy.context.object;helper.name='Placement envelope';helper.scale=(1,1.5,2)
s.rig_mode='MESH';s.rig_mesh=helper;s.rig_mesh_distribution='FACES';s.rig_mesh_offset=.1;s.scope='SCENE'
s.rig_aim_mode='OBJECT';s.rig_target=None  # Unused target settings must never block normals.
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
collection=s.camera_collection
cameras=sorted((o for o in collection.objects if o.type=='CAMERA'),key=lambda o:o['lichtfeld_camera_index'])
assert len(cameras)==6 and original.animation_data.action==action and original.data.lens==original_lens
assert not helper.hide_render and helper not in ext.sources_for(bpy.context)
capture=ext.preflight.synchronous(bpy.context,ext.preferences())
assert helper.name not in capture['sources']
job=dict(id='helper-visibility',sources=capture['sources'],visibility_sources=capture['visibility_sources'],source_visibility=capture['visibility'])
for _ in ext.ui_runtime.source_steps(bpy.context.scene,job,True):pass
assert helper.hide_get()
for _ in ext.ui_runtime.source_steps(bpy.context.scene,job,False):pass
assert not helper.hide_get()
bpy.context.view_layer.update()
for c in cameras:
    forward=c.matrix_world.to_quaternion()@Vector((0,0,-1))
    assert forward.dot(-c.matrix_world.translation.normalized())>.999
ids=[c.as_pointer() for c in cameras]
s.rig_mesh_orientation='OUTWARD'
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
bpy.context.view_layer.update()
for c in cameras:
    assert (c.matrix_world.to_quaternion()@Vector((0,0,-1))).dot(c.matrix_world.translation.normalized())>.999
assert [c.as_pointer() for c in cameras]==ids
s.rig_mesh_distribution='SURFACE';s.views=41
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
assert sum(o.type=='CAMERA' for o in collection.objects)==41
s.rig_mesh_orientation='TARGET';s.rig_aim_mode='SOURCE';s.rig_aim_offset=(.2,.3,.4)
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
assert all(o.constraints.get(ext.rig_edit.AIM) for o in collection.objects if o.type=='CAMERA')
recipe=ext.rig_recipe(s);s.rig_mesh_orientation='INWARD';bpy.ops.lichtfeld.read_rig()
assert ext.rig_recipe(s)==recipe
helper.name='Renamed placement envelope';s.rig_mesh=None
assert bpy.ops.lichtfeld.read_rig()=={'FINISHED'} and s.rig_mesh==helper
data=bpy.data.cameras.new('Mirrored manual camera');camera=bpy.data.objects.new('Mirrored manual camera',data)
collection.objects.link(camera)
camera.scale.x=-1;bpy.context.view_layer.update()
try:ext.cameras_for(s)
except ValueError:pass
else:raise AssertionError('Mirrored camera passed capture validation')
bpy.data.objects.remove(camera,do_unlink=True);bpy.data.cameras.remove(data)
print('MESH_RIG_NONDESTRUCTIVE_NORMALS_COUNT_TARGET_AND_RECIPE_PASS',flush=True)

# Remember capture surfaces, not the selected placement guides. They must stay
# absent after replacing the guide and after leaving mesh placement altogether.
cube=bpy.data.objects['Cube']
s.scope='SELECTION';s.source_objects.clear();s.source_selection=''
for obj in bpy.context.selected_objects:obj.select_set(False)
cube.select_set(True);helper.select_set(True)
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
assert [item.object for item in s.source_objects]==[cube]
replacement=helper.copy();replacement.data=helper.data.copy()
bpy.context.scene.collection.objects.link(replacement);s.rig_mesh=replacement
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
assert ext.sources_for(bpy.context)==[cube]
s.rig_mode='SPHERE';s.rig_mesh=None;s.views=4
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
assert ext.sources_for(bpy.context)==[cube]
print('RIG_GUIDES_NEVER_REMEMBERED_AS_CAPTURE_CONTENT_PASS',flush=True)
ext.ui_runtime.clear()

# A rectangular grid follows the guide's world transform, with no cameras
# inserted between passes and with the existing managed-rig Apply behavior.
s.scope='SCENE'
s.rig_mode='MESH'
s.rig_mesh_distribution='GRID'
s.rig_mesh_orientation='INWARD'
s.rig_grid_rows=3
s.rig_grid_columns=4
s.rig_grid_distance=2.5
s.scope='SELECTION'
s.source_objects.clear()
s.source_selection=''
for obj in bpy.context.selected_objects:
    obj.select_set(False)
cube.select_set(True)
assert bpy.ops.lichtfeld.create_planar_grid_guide()=={'FINISHED'}
guide=s.rig_mesh
assert bpy.context.active_object == guide and ext.sources_for(bpy.context) == [cube]
s.scope='SCENE'
guide.location=(8, 4, 2)
guide.scale=(3, 2, 1)
for tilt in (0, 1.57079632679, .52):
    guide.rotation_euler.x=tilt
    bpy.context.view_layer.update()
    assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
    bpy.context.view_layer.update()
    cameras=sorted((o for o in s.camera_collection.objects if o.get('lichtfeld_generated')),
                   key=lambda o:o['lichtfeld_camera_index'])
    assert len(cameras)==12 and guide not in ext.sources_for(bpy.context)
    normal=(guide.matrix_world.to_3x3() @ Vector((0,0,1))).normalized()
    up=(guide.matrix_world.to_3x3() @ Vector((0,1,0))).normalized()
    for index,camera in enumerate(cameras):
        row,column=divmod(index,4)
        if row%2:
            column=3-column
        expected=guide.matrix_world @ Vector((-.75+.5*column,-1+(row+.5)*2/3,0))+normal*2.5
        assert (camera.matrix_world.translation-expected).length<1e-4
        rotation=camera.matrix_world.to_quaternion()
        assert (rotation @ Vector((0,0,-1))).dot(-normal)>.999
        assert (rotation @ Vector((0,1,0))).dot(up)>.999
# A 24 mm lens with a 36 mm sensor covers 3.75 m across a square frame at 2.5 m.
# At 50% overlap the 6 x 4 m rectangle needs four columns and three rows.
scene = bpy.context.scene
scene.render.resolution_x = scene.render.resolution_y = 1024
scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
s.override_optics = False
s.override_shift = False
s.rig_lens = 24
for tilt in (0, 1.57079632679):
    guide.rotation_euler.x = tilt
    bpy.context.view_layer.update()
    assert bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=50) == {'FINISHED'}
    assert (s.rig_grid_rows, s.rig_grid_columns) == (3, 4)
guide.rotation_euler.x = .52
bpy.context.view_layer.update()
scene.render.resolution_y = 512
assert bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=50) == {'FINISHED'}
assert (s.rig_grid_rows, s.rig_grid_columns) == (5, 4)
scene.render.resolution_y = 1024
s.override_shift = True
s.capture_shift_x = .25
assert bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=50) == {'FINISHED'}
assert (s.rig_grid_rows, s.rig_grid_columns) == (3, 7)
s.capture_shift_x = .6
try:
    bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=50)
except RuntimeError as error:
    assert 'optical axis' in str(error)
else:
    raise AssertionError('A shift beyond the guide coverage range was accepted')
assert (s.rig_grid_rows, s.rig_grid_columns) == (3, 7)
s.override_shift = False
bpy.context.view_layer.objects.active = guide
assert bpy.ops.object.mode_set(mode='EDIT') == {'FINISHED'}
assert not bpy.ops.lichtfeld.suggest_planar_grid_spacing.poll()
assert bpy.ops.object.mode_set(mode='OBJECT') == {'FINISHED'}
assert bpy.ops.lichtfeld.suggest_planar_grid_spacing.poll()
scene.render.resolution_y = 512
assert bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=50) == {'FINISHED'}
s.rig_grid_distance = .01
try:
    bpy.ops.lichtfeld.suggest_planar_grid_spacing(overlap=95)
except RuntimeError as error:
    assert 'Reduce overlap' in str(error)
else:
    raise AssertionError('Over-budget spacing was accepted')
assert (s.rig_grid_rows, s.rig_grid_columns) == (5, 4)
assert len(cameras) == 12 and all(o.name in s.camera_collection.objects for o in cameras)
s.rig_mesh_orientation = 'OUTWARD'
assert not bpy.ops.lichtfeld.suggest_planar_grid_spacing.poll()
s.rig_mesh_orientation = 'INWARD'
print('PLANAR_GRID_SPACING_PROJECTED_OVERLAP_AND_BUDGET_PASS', flush=True)
s.rig_grid_rows=8
assert bpy.ops.lichtfeld.read_rig()=={'FINISHED'} and s.rig_grid_rows==3
before=[tuple(o.location) for o in cameras]
guide.data.vertices[0].co.x+=.3
try:
    bpy.ops.lichtfeld.create_rig()
except RuntimeError as error:
    assert 'rectangle' in str(error)
else:
    raise AssertionError('Non-rectangular grid was accepted')
assert before==[tuple(o.location) for o in cameras]
print('PLANAR_GRID_PARALLEL_PASSES_POSE_PERSISTENCE_ROLLBACK_PASS',flush=True)

guide.data.vertices[0].co.x-=.3
s.rig_grid_rows=1
s.rig_grid_columns=3
try:
    bpy.ops.lichtfeld.create_rig()
except RuntimeError as error:
    assert '1,000 cameras' in str(error)
else:
    raise AssertionError('An undersized grid was accepted')
assert before==[tuple(o.location) for o in cameras]
s.rig_grid_columns=4
s.rig_mesh_orientation='OUTWARD'
assert bpy.ops.lichtfeld.create_rig()=={'FINISHED'}
bpy.context.view_layer.update()
cameras=[o for o in s.camera_collection.objects if o.get('lichtfeld_generated')]
assert len(cameras)==4
assert all((camera.matrix_world.to_quaternion() @ Vector((0,0,-1))).dot(normal)>.999 for camera in cameras)
nominal = [camera.matrix_world.copy() for camera in cameras]
s.rig_position_variation = 10
s.rig_rotation_variation = .07
assert bpy.ops.lichtfeld.create_rig() == {'FINISHED'}
bpy.context.view_layer.update()
for camera, baseline in zip(cameras, nominal):
    nearest = min((other.translation - baseline.translation).length for other in nominal if other != baseline)
    offset = camera.matrix_world.translation - baseline.translation
    assert 0 < offset.length <= nearest * .10001
    assert abs(offset.dot(normal)) < 1e-5
    angle = baseline.to_quaternion().rotation_difference(camera.matrix_world.to_quaternion()).angle
    assert 0 < min(angle, 2 * math.pi - angle) <= .07001, angle
assert bpy.ops.lichtfeld.read_rig() == {'FINISHED'} and s.rig_position_variation == 10
s.rig_mesh=None
s.camera_collection=None
s.capture_collections.clear()
assert guide not in ext.sources_for(bpy.context)
print('PLANAR_GRID_SELECTION_LIMIT_AND_ABANDONED_GUIDE_PASS',flush=True)
