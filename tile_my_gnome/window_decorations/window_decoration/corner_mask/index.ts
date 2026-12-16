import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import type Meta from 'gi://Meta';

import type { CornerRadii } from '../../../border_painter/index.js';

/** The corners a window is reshaped to, and the corners its app drew itself. */
export interface CornerShape {
    /** Radius every corner is forced to, in logical pixels. */
    readonly radius: number;
    /** The app's own rounding (detected), so a rounder app corner can be filled in. */
    readonly appRadii: CornerRadii;
}

/** Clutter pads an effect's offscreen texture by this much in total, centered (device pixels). */
const TEXTURE_PADDING = 3;

const DECLARATIONS = `
uniform sampler2D tex;
uniform float size_x;
uniform float size_y;
uniform float texture_x;
uniform float texture_y;
uniform float resource_scale;
uniform float frame_x;
uniform float frame_y;
uniform float frame_w;
uniform float frame_h;
uniform float radius;
uniform float app_tl;
uniform float app_tr;
uniform float app_br;
uniform float app_bl;

/* Share of the pixel at (dx, dy) from the corner that lies inside a circle corner
   of radius r, with its anti-aliased edge moved out by grow pixels. */
float tmg_coverage(float dx, float dy, float r, float grow) {
    if (r <= 0.0 || dx >= r || dy >= r)
        return 1.0;
    float outside = length(vec2(r - dx, r - dy)) - r;
    return clamp(0.5 + grow - outside, 0.0, 1.0);
}

/* The offscreen texture is the surface plus a padding all around, in device pixels. */
vec2 tmg_to_frame(vec2 uv) {
    vec2 texture_size = vec2(texture_x, texture_y);
    vec2 padding = (texture_size - vec2(size_x, size_y) * resource_scale) * 0.5;
    return (uv * texture_size - padding) / resource_scale - vec2(frame_x, frame_y);
}

vec2 tmg_to_uv(vec2 pos) {
    vec2 texture_size = vec2(texture_x, texture_y);
    vec2 padding = (texture_size - vec2(size_x, size_y) * resource_scale) * 0.5;
    return ((pos + vec2(frame_x, frame_y)) * resource_scale + padding) / texture_size;
}

/* Width of the app's rounded edge (outline, highlight) replaced when squaring it off. */
const float ARC_BAND = 3.0;

void tmg_shape() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 pos = tmg_to_frame(uv);
    vec4 color = texture2D(tex, uv);
    bool left = pos.x < frame_w * 0.5;
    bool top = pos.y < frame_h * 0.5;
    float dx = left ? pos.x : frame_w - pos.x;
    float dy = top ? pos.y : frame_h - pos.y;
    float limit = min(frame_w, frame_h) * 0.5;
    float forced = min(radius, limit);
    float own = min(top ? (left ? app_tl : app_tr) : (left ? app_bl : app_br), limit);
    float reach = max(forced, own);

    if (dx >= 0.0 && dy >= 0.0 && dx < reach && dy < reach) {
        if (own > forced) {
            /* Square the app's corner off by carrying its straight edges on into it:
               the same row past the arc near the top/bottom edge, the same column
               near the side edge. The arc's own outline and highlight, a few pixels
               wide, is replaced too, along with its see-through edge pixels. */
            float past = own + 0.5;
            vec2 corner = dy < dx ? vec2(past, dy) : vec2(dx, past);
            vec2 edge = vec2(left ? corner.x : frame_w - corner.x, top ? corner.y : frame_h - corner.y);
            vec4 fill = texture2D(tex, tmg_to_uv(edge));
            /* Only the opacity the app's pixel lacks next to its edge is filled in under it:
               a translucent (blurred) window is as see-through inside the arc as at the edge,
               and filling it fully there would darken the corner. */
            float missing = clamp(1.0 - color.a / max(fill.a, 0.001), 0.0, 1.0);
            vec4 over = color + fill * missing;
            color = mix(fill, over, tmg_coverage(dx, dy, own, -ARC_BAND));
        }
        /* The cut reaches 1px under the border ring, so no background shows between them. */
        color *= tmg_coverage(dx, dy, forced, 1.0);
    }
    cogl_color_out = color * cogl_color_in.a;
}
`;

let effectType: (new () => Clutter.ShaderEffect) | null = null;

/** Registered once per shell process: re-enabling the extension reuses the type. */
function cornerEffectType(): new () => Clutter.ShaderEffect {
    effectType ??= GObject.registerClass({ GTypeName: 'TileMyGnomeCornerMaskEffect' },
        class CornerMaskEffect extends Clutter.ShaderEffect {
            override vfunc_paint(node: Clutter.PaintNode, context: Clutter.PaintContext, flags: Clutter.EffectPaintFlags): void {
                // Redirecting a cloned surface offscreen makes Mutter's native blur
                // sample the backdrop at the source window instead of at the clone,
                // so a clone paints the surface directly. Not through BYPASS_EFFECT:
                // that drops the offscreen framebuffer, so the window's next own paint
                // reallocates it — every frame while a clone and the window both paint
                // (moving a window to another workspace), stuttering and showing the
                // fresh texture's leftover contents for a frame.
                const actor = this.get_actor();
                if (actor?.is_in_clone_paint()) {
                    node.add_child(Clutter.ActorNode.new(actor, -1));
                    return;
                }
                // The offscreen copy is reused while the app draws nothing new, but the
                // native blur in it also holds the backdrop: once a workspace switch ends,
                // a copy made mid-animation still shows the previous workspace's windows
                // behind the blur. Redraw it on every paint so the backdrop is current.
                super.vfunc_paint(node, context, flags | Clutter.EffectPaintFlags.ACTOR_DIRTY);
            }

            override vfunc_get_static_snippet(): Cogl.Snippet {
                const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, null);
                snippet.set_replace('tmg_shape();');
                return snippet;
            }
        });
    return effectType;
}

function floatValue(value: number): GObject.Value {
    const holder = new GObject.Value();
    holder.init(GObject.TYPE_FLOAT);
    holder.set_float(value);
    return holder;
}

function intValue(value: number): GObject.Value {
    const holder = new GObject.Value();
    holder.init(GObject.TYPE_INT);
    holder.set_int(value);
    return holder;
}

/**
 * CornerMask — reshapes a window's corners to one radius, whatever the app
 * drew: corners rounder than the app's are cut away, and corners the app
 * rounded more are filled in with the color of the app's own edge. Applied
 * to the window's surface only, so the border ring around it is untouched.
 */
export class CornerMask {
    private readonly effect: Clutter.ShaderEffect;
    private readonly surface: Clutter.Actor | null;
    private shape: CornerShape | null = null;
    private uniforms = '';

    constructor(
        private readonly window: Meta.Window,
        actor: Meta.WindowActor,
    ) {
        // The first child is the app's surface; the ring is added after it.
        this.surface = actor.get_first_child();
        this.effect = new (cornerEffectType())();
        this.effect.enabled = false;
        this.surface?.add_effect(this.effect);
        this.surface?.connectObject('notify::size', () => this.sync(), this);
    }

    /** null leaves the window as the app drew it. */
    update(shape: CornerShape | null): void {
        this.shape = shape;
        this.sync();
    }

    /** Re-reads the window geometry; called on every move/resize. */
    sync(): void {
        const surface = this.surface;
        const shape = this.shape;
        if (!surface || !shape) {
            this.effect.enabled = false;
            return;
        }
        const frame = this.window.get_frame_rect();
        const buffer = this.window.get_buffer_rect();
        const scale = surface.get_resource_scale() || 1;
        const values: Record<string, number> = {
            size_x: surface.width,
            size_y: surface.height,
            texture_x: Math.ceil(surface.width * scale) + TEXTURE_PADDING,
            texture_y: Math.ceil(surface.height * scale) + TEXTURE_PADDING,
            resource_scale: scale,
            frame_x: frame.x - buffer.x - surface.x,
            frame_y: frame.y - buffer.y - surface.y,
            frame_w: frame.width,
            frame_h: frame.height,
            radius: shape.radius,
            app_tl: shape.appRadii.topLeft,
            app_tr: shape.appRadii.topRight,
            app_br: shape.appRadii.bottomRight,
            app_bl: shape.appRadii.bottomLeft,
        };
        const key = JSON.stringify(values);
        if (key !== this.uniforms) {
            this.uniforms = key;
            this.effect.set_uniform_value('tex', intValue(0));
            for (const [name, value] of Object.entries(values))
                this.effect.set_uniform_value(name, floatValue(value));
            this.effect.queue_repaint();
        }
        this.effect.enabled = frame.width > 0 && frame.height > 0;
    }

    /** Runs `action` with the app's own corners showing, so they can be read. */
    whileOff(action: () => void): void {
        const enabled = this.effect.enabled;
        this.effect.enabled = false;
        try {
            action();
        } finally {
            this.effect.enabled = enabled;
        }
    }

    destroy(): void {
        this.surface?.disconnectObject(this);
        this.surface?.remove_effect(this.effect);
    }
}
