# SPDX-FileCopyrightText: 2026 LichtFeld Studio Authors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Blender operators for planar mesh rigs."""
import math

import bpy

from .rig_mesh import (MAX_GRID_VIEWS, MIN_GRID_VIEWS, evaluated_guide, grid_geometry, rectangle_axes)


class LF_OT_planar_grid_guide(bpy.types.Operator):
    bl_idname = 'lichtfeld.create_planar_grid_guide'
    bl_label = 'Create plane guide'
    bl_description = 'Create a rectangular guide at the 3D cursor. Move, scale or rotate it to cover the desired area'
    bl_options = {'REGISTER', 'UNDO'}

    @classmethod
    def poll(cls, context):
        from .rig_edit import guide_creation_poll
        return guide_creation_poll(cls, context)

    def execute(self, context):
        from . import preflight

        settings = context.scene.lichtfeld_training
        sources = []
        if settings.scope == 'SELECTION' and not settings.source_objects:
            helpers = preflight.capture_helpers(settings)
            sources = [obj for obj in preflight.selection_objects(context) if preflight.is_surface(obj, helpers)]
        mesh = bpy.data.meshes.new('LichtFeld Grid Guide')
        mesh.from_pydata([(-1,-1,0), (1,-1,0), (1,1,0), (-1,1,0)], [], [(0,1,2,3)])
        guide = bpy.data.objects.new(mesh.name, mesh)
        guide.location = context.scene.cursor.location
        guide['lichtfeld_grid_guide'] = True
        guide.display_type = 'WIRE'
        guide.hide_render = True
        context.scene.collection.objects.link(guide)
        settings.rig_mesh = guide
        if sources:
            for _ in preflight.remember_sources(settings, sources):
                pass
        for obj in context.selected_objects:
            obj.select_set(False)
        guide.select_set(True)
        context.view_layer.objects.active = guide
        self.report({'INFO'}, 'Plane guide created. Adjust it in the viewport, then apply the rig')
        return {'FINISHED'}


class LF_OT_planar_grid_spacing(bpy.types.Operator):
    bl_idname = 'lichtfeld.suggest_planar_grid_spacing'
    bl_label = 'Suggest spacing…'
    bl_description = 'Set passes and views per pass from estimated image overlap on the guide plane'
    bl_options = {'REGISTER', 'UNDO'}

    overlap: bpy.props.IntProperty(name='Overlap on guide plane', subtype='PERCENTAGE', default=70, min=0, max=95,
        description='Minimum overlap between adjacent views on the plane; lens shift can increase it to cover the edges')

    @classmethod
    def poll(cls, context):
        from . import rig_edit

        settings = context.scene.lichtfeld_training
        if settings.rig_mode != 'MESH' or settings.rig_mesh_distribution != 'GRID':
            return False
        if not rig_edit.guide_creation_poll(cls, context, action='suggest spacing'):
            return False
        if settings.rig_mesh is None:
            cls.poll_message_set('Choose a rectangular guide')
            return False
        if settings.rig_mesh_orientation != 'INWARD':
            cls.poll_message_set('Set Look to Inward to suggest spacing')
            return False
        return True

    def invoke(self, context, event):
        return context.window_manager.invoke_props_dialog(self, width=320, confirm_text='Suggest')

    def draw(self, context):
        self.layout.prop(self, 'overlap')
        self.layout.label(text='Review the new counts before applying the rig.')

    def execute(self, context):
        from . import capture_settings

        settings = context.scene.lichtfeld_training
        try:
            corners, _ = grid_geometry(evaluated_guide(context, settings.rig_mesh))
            _, _, width, height = rectangle_axes(corners)
            projection = capture_settings.rig_projection(context.scene, settings, context.evaluated_depsgraph_get())
            # Keep a centered footprint inside the shifted image to cover both guide edges.
            usable = tuple(2 * settings.rig_grid_distance * (1 - abs(projection[i][2])) / projection[i][i]
                           for i in range(2))
            if not all(math.isfinite(length) and length > 0 for length in usable):
                raise ValueError('Reduce lens shift so the optical axis is inside the capture frame')
            step_x, step_y = (length * (1 - self.overlap / 100) for length in usable)
            columns = max(1, math.ceil(math.nextafter(width / step_x, 0)))
            rows = max(1, math.ceil(math.nextafter(height / step_y, 0)))
            columns = max(columns, math.ceil(MIN_GRID_VIEWS / rows))
            if rows * columns > MAX_GRID_VIEWS:
                raise ValueError(f'{rows * columns:,} cameras needed (limit {MAX_GRID_VIEWS:,}). Reduce overlap, increase distance or use a wider lens')
        except (ValueError, RuntimeError) as error:
            self.report({'ERROR'}, str(error))
            return {'CANCELLED'}
        settings.rig_grid_rows = rows
        settings.rig_grid_columns = columns
        self.report({'INFO'}, f'{rows:,} passes × {columns:,} views. Apply the rig to update cameras')
        return {'FINISHED'}


CLASSES = (LF_OT_planar_grid_guide, LF_OT_planar_grid_spacing)
