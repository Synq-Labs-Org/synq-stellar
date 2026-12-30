/**
 * A living glass orb: the same drop of glass as our orb pictures, flowing. Decorative only, and loaded on its own, after
 * the page: ui/Orb.tsx draws the picture first and keeps it wherever this cannot draw.
 *
 * One hidden WebGL context serves every orb on the page. Each frame the visible orbs are drawn side by side into one
 * atlas, and each is copied into its own 2D canvas. The shader has no clock: everything that moves is worked out here
 * and passed in, so there is no float drift and the shader stays cheap (four looks at the surface per pixel, no marching).
 *
 * An orb's canvas is 1.25 times its diameter, as the picture is (340px for a 272px orb), which leaves room for the
 * surface to lean and stretch.
 */
import type { OrbLook } from "../ui/Orb.tsx";

type Vec3 = readonly [number, number, number];
interface Look { a: Vec3; b: Vec3; d: Vec3; t: number; thk: number; fold: number; rim: number; amp: number; ph: number; sat: number }

/** The numbers the six pictures were rendered with. */
const LOOKS: Readonly<Record<OrbLook, Look>> = {
  halo: { a: [0.04, 0.1, 0.42], b: [0.62, 0.22, 0.03], d: [0.55, 0.45, 0.4], t: 4, thk: 2.3, fold: 0.018, rim: 3.1, amp: 0.022, ph: 0.4, sat: 0.8 },
  abyss: { a: [0.02, 0.08, 0.95], b: [0.05, 0.35, 1], d: [0.25, 0.75, 0.9], t: 1.2, thk: 1.7, fold: 0.027, rim: 2.2, amp: 0.03, ph: 0, sat: 1 },
  ember: { a: [0.95, 0.22, 0.02], b: [1, 0.5, 0.08], d: [0.95, 0.45, 0.5], t: 2.6, thk: 1.3, fold: 0.027, rim: 2.2, amp: 0.03, ph: 4.6, sat: 0.7 },
  silver: { a: [0.16, 0.17, 0.2], b: [0.36, 0.38, 0.42], d: [0.6, 0.62, 0.66], t: 5.3, thk: 1.9, fold: 0.027, rim: 2.2, amp: 0.03, ph: 0, sat: 0.12 },
  violet: { a: [0.3, 0.05, 0.85], b: [0.75, 0.12, 0.75], d: [0.45, 0.6, 1], t: 7.1, thk: 2, fold: 0.027, rim: 2.2, amp: 0.03, ph: 1, sat: 1 },
  sea: { a: [0, 0.42, 0.42], b: [0.05, 0.65, 0.5], d: [0.5, 0.9, 0.75], t: 8.4, thk: 1.5, fold: 0.027, rim: 2.2, amp: 0.03, ph: 3, sat: 1 },
};

const VERTEX = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";

const FRAGMENT = `precision highp float;
uniform vec3 uView;                 /* origin x, origin y, size, in atlas pixels */
uniform vec4 uStretch;              /* inverse stretch, column major */
uniform vec2 uLean;
uniform vec3 uAxA,uAxB,uTnA,uTnB;   /* each fold: its axis and the direction its waves run */
uniform vec4 uFoldA,uFoldB;         /* offset, wave phase, wave height, depth */
uniform vec4 uStrand;               /* second strand gap a, b; second wave phase a, b */
uniform vec4 uW;                    /* phases of the surface swell */
uniform vec3 uWarpNow,uWarpWas;
uniform vec4 uShape;                /* slow changes of the outline */
uniform vec4 uPtr;                  /* direction, height */
uniform vec4 uRip0,uRip1;           /* direction, age */
uniform vec2 uRipAmp;
uniform vec3 A,B,D;
uniform vec4 uMat;                  /* film thickness, rim power, hue phase, saturation */
uniform vec4 uFixed;                /* room-fixed highlight frame: cos, sin, phase; swirl phase */
uniform float uAmp,uLive;

float wob(vec3 p){
  return sin(p.x*2.1+uW.x)*sin(p.y*2.6-uW.y)*.5+sin(p.y*3.3+p.z*2.+uW.z)*.3+sin(p.x*1.7-p.z*3.1+uW.w)*.35;
}
vec3 flow(vec3 q){ return q+.085*(sin(q.yzx*2.3+uWarpNow)-sin(q.yzx*2.3+uWarpWas)); }
float ripple(vec3 q,vec4 r,float amp,float soft){
  if(amp<=0.)return 0.;
  float x=(acos(clamp(dot(q,r.xyz),-1.,1.))-r.w*3.1)*(4.-1.3*soft);
  return amp*(1.-.4*soft)*exp(-x*x)*(1.-.9*x*x);
}
/* The surface's height above the sphere in direction q. soft widens the folds, for the outline. */
float height(vec3 q,float soft){
  vec3 w=flow(q);
  float va=dot(w,uTnA),vb=dot(w,uTnB);
  float a=dot(w,uAxA)-uFoldA.x-uFoldA.z*sin(va*2.4+uFoldA.y)-.028*sin(va*3.4+uStrand.z)*(1.-soft)*uLive;
  float b=dot(w,uAxB)+uFoldB.x+uFoldB.z*sin(vb*2.1+uFoldB.y)+.028*sin(vb*3.1+uStrand.w)*(1.-soft)*uLive;
  float k=1.-.72*soft;
  float sa=uStrand.x*(1.+.55*uLive*sin(va*1.9+uStrand.w)),sb=uStrand.y*(1.+.55*uLive*sin(vb*1.7+uStrand.z));
  float ridge=uFoldA.w*(exp(-a*a*190.*k)+.45*mix(1.,.15+.85*smoothstep(.35,.8,q.z),uLive)*exp(-(a-sa)*(a-sa)*420.*k*(1.-.55*uLive))-.7*smoothstep(0.,.35,a)*(1.-smoothstep(.2,.55,a)))
             +uFoldB.w*(exp(-b*b*160.*k)+.4*mix(1.,.15+.85*smoothstep(.35,.8,q.z),uLive)*exp(-(b+sb)*(b+sb)*380.*k*(1.-.55*uLive))-.7*smoothstep(0.,.35,-b)*(1.-smoothstep(.2,.55,-b)));
  float h=uAmp*wob(w)*(1.-.3*soft)+ridge*(1.-.74*soft);
  h+=uShape.x*(q.x*q.x-q.y*q.y)+uShape.y*2.*q.x*q.y+uShape.z*(q.x*q.x*q.x-3.*q.x*q.y*q.y)+uShape.w*(3.*q.x*q.x*q.y-q.y*q.y*q.y);
  if(uPtr.w>0.)h+=uPtr.w*exp((dot(q,uPtr.xyz)-1.)*6.);
  h+=ripple(q,uRip0,uRipAmp.x,soft)+ripple(q,uRip1,uRipAmp.y,soft);
  return h;
}
float box(vec3 r,vec3 d,float w,float s){return smoothstep(w,w+s,dot(r,normalize(d)));}
vec3 film(float c,float t){
  return .5+.5*cos(6.2831*(t*vec3(1.,1.22,1.5)*sqrt(1.-(1.-c*c)/1.9))+vec3(0.,.5,1.1)+uMat.z);
}
void main(){
  vec2 uv=(2.*(gl_FragCoord.xy-uView.xy)-uView.z)/uView.z-uLean;
  vec2 s=mat2(uStretch.xy,uStretch.zw)*uv;
  float len=max(length(s),1e-5);
  if(len>.99){gl_FragColor=vec4(0.);return;}
  vec2 dir=s/len;
  float rs=.8+height(vec3(dir,0.),uLive);
  float cover=clamp((rs-len)*uView.z*.5+.5,0.,1.);
  if(cover<=0.){gl_FragColor=vec4(0.);return;}
  float rho=min(len/rs,1.-1.6/uView.z);
  vec3 q=vec3(dir*rho,sqrt(1.-rho*rho));
  float d=height(q,0.),R=.8+d;
  vec3 t1=normalize(cross(abs(q.y)<.9?vec3(0.,1.,0.):vec3(1.,0.,0.),q)),t2=cross(q,t1);
  float e=.0035;
  vec3 grad=(t1*(height(normalize(q+t1*e),0.)-d)+t2*(height(normalize(q+t2*e),0.)-d))/e;
  vec3 n=normalize(q-grad/R),p=q*R;
  float c=clamp(n.z,0.,1.),f=pow(1.-c,uMat.y);
  vec3 r=reflect(vec3(0.,0.,-1.),n);
  vec3 u=vec3(uFixed.x*r.x+uFixed.y*r.y,uFixed.x*r.y-uFixed.y*r.x,r.z);
  float hi=exp(-pow((u.x-.80-.12*sin(u.y*2.2+uFixed.z))*(17.-6.*uLive),2.))*smoothstep(-.7,.5,u.y)*1.2
          +exp(-pow((u.x+.86+.10*sin(u.y*2.-uFixed.z))*(20.-7.*uLive),2.))*(1.-smoothstep(-.4,.8,u.y))*1.1
          +box(r,vec3(-.6,.8,-.15),.93,.06)*.8+box(r,vec3(.35,-.95,-.35),.89,.13)*(.8-.3*uLive)+box(r,vec3(.9,.25,-.4),.94,.05)*.9;
  float ang=atan(p.y,p.x);
  float swirl=.5+.5*sin(ang*2.+1.1*sin(ang+uW.w*.8-uFixed.z*.48)+n.x*3.+uFixed.w);
  vec3 ir=film(c,uMat.x+.55*wob(flow(p*1.5+n*.4)));
  ir=mix(vec3(dot(ir,vec3(.3,.5,.2))),ir,uMat.w);
  vec3 tint=mix(A,B,swirl);
  ir=mix(ir,(.25+ir)*tint/max(max(tint.r,max(tint.g,tint.b)),.01),.45);
  float mid=(1.-smoothstep(.35,.93,c))*smoothstep(-.1,.5,c);
  vec3 col=tint*mid*.62+tint*f*.7+ir*f*1.25+mix(vec3(1.),ir,.35*uMat.w)*hi*(.10-.08*uLive+f*1.9)+D*(1.-smoothstep(0.,.42,c))*.75;
  col+=vec3(pow(1.-c,8.)*.5);
  col=1.-exp(-col*1.55);
  col+=(fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))-.5)/255.;
  gl_FragColor=vec4(max(col,0.)*cover,cover);
}`;

const UNIFORMS = ["uView", "uStretch", "uLean", "uAxA", "uAxB", "uTnA", "uTnB", "uFoldA", "uFoldB", "uStrand", "uW",
  "uWarpNow", "uWarpWas", "uShape", "uPtr", "uRip0", "uRip1", "uRipAmp", "A", "B", "D", "uMat", "uFixed", "uAmp", "uLive"] as const;
type Uniforms = Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;

/* Slow, never-repeating drift: three sines whose rates have no common measure. */
function noise(time: number, channel: number, seed: number): number {
  const k = channel * 7.31 + seed * 3.17;
  const rate = 0.085 + 0.075 * (((channel * 0.618034 + seed * 0.414214) % 1 + 1) % 1);
  return (Math.sin(time * rate + k) + 0.6 * Math.sin(time * rate * 1.618034 + k * 2.3) + 0.35 * Math.sin(time * rate * 2.414214 + k * 4.1)) / 1.6;
}
/* Zero at the start, so the first frame is the picture; free of it after half a minute. */
const drift = (time: number, channel: number, seed: number): number =>
  noise(time, channel, seed) - noise(0, channel, seed) * Math.exp(-time / 14);

/** A damped spring, stepped in closed form-sized pieces so a long frame cannot blow it up. */
class Spring {
  value = 0;
  speed = 0;
  target = 0;
  private readonly omega: number;
  private readonly zeta: number;
  constructor(omega: number, zeta = 1) { this.omega = omega; this.zeta = zeta; }
  step(dt: number): void {
    const n = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.speed += (this.omega * this.omega * (this.target - this.value) - 2 * this.zeta * this.omega * this.speed) * h;
      this.value += this.speed * h;
    }
  }
}

interface Ripple { x: number; y: number; z: number; age: number }

export interface LiveOrbOptions {
  look: OrbLook;
  /** The orb's diameter in CSS px as shown. */
  size: number;
  /** Orbs with different seeds drift apart. Every orb starts exactly as the picture. */
  seed: number;
  /** True once the canvas holds a live frame; false when the picture should stand in again. */
  onLive: (live: boolean) => void;
}

export interface LiveOrb {
  /** The same drop of glass takes on another look, over a moment. */
  setLook(look: OrbLook): void;
  resize(size: number): void;
  /** How fast the orb is being carried across the screen, CSS px per second. (0, 0) when it stops. */
  setVelocity(vx: number, vy: number): void;
  /** The pointer, from the orb's centre in CSS px; null when it has gone. */
  pointer(point: { x: number; y: number } | null): void;
  /** One soft ripple from a point given like the pointer's. */
  press(x: number, y: number): void;
  destroy(): void;
}

const CHANGE_SECONDS = 0.7;
/** Every number of one look on its way to another's, gently at both ends. */
function between(from: Look, to: Look, at: number): Look {
  const t = at * at * (3 - 2 * at);
  const mix = (a: number, b: number): number => (t === 1 ? b : a + (b - a) * t);
  const colour = (a: Vec3, b: Vec3): Vec3 => [mix(a[0], b[0]), mix(a[1], b[1]), mix(a[2], b[2])];
  return {
    a: colour(from.a, to.a), b: colour(from.b, to.b), d: colour(from.d, to.d), t: mix(from.t, to.t), thk: mix(from.thk, to.thk), fold: mix(from.fold, to.fold),
    rim: mix(from.rim, to.rim), amp: mix(from.amp, to.amp), ph: mix(from.ph, to.ph), sat: mix(from.sat, to.sat),
  };
}

interface Instance {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  options: LiveOrbOptions;
  size: number;
  look: Look;
  /** While it is taking on another look: where it came from, where it goes, and how far, 0 to 1. */
  change: { from: Look; to: Look; at: number } | null;
  time: number;
  /** Seconds owed to a small orb that skipped frames. */
  owed: number;
  visible: boolean;
  live: boolean;
  dirty: boolean;
  point: { x: number; y: number } | null;
  bulge: [Spring, Spring, Spring];
  stretch: [Spring, Spring];
  carried: [number, number];
  ripples: Ripple[];
}

class Stage {
  private readonly atlas = document.createElement("canvas");
  gl: WebGLRenderingContext | null = null;
  private uniforms: Uniforms | null = null;
  private readonly orbs = new Set<Instance>();
  private frame = 0;
  private last = 0;
  private count = 0;
  private interval = 1000 / 60;
  private slowFor = 0;
  private fastFor = 0;
  private quality = 0;
  private before = 0;
  private rest = 0;
  private broken = false;
  private readonly seen = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) for (const orb of this.orbs) {
        if (orb.canvas === entry.target) { orb.visible = entry.isIntersecting; orb.dirty = true; }
      }
      this.wake();
    })
    : null;

  constructor() {
    this.atlas.width = this.atlas.height = 1;
    this.build();
    this.atlas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.uniforms = null;
      for (const orb of this.orbs) this.setLive(orb, false);
    });
    this.atlas.addEventListener("webglcontextrestored", () => {
      this.build();
      for (const orb of this.orbs) orb.dirty = true;
      this.wake();
    });
    document.addEventListener("visibilitychange", () => this.wake());
  }

  private build(): void {
    const attributes: WebGLContextAttributes = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" };
    this.gl ??= this.atlas.getContext("webgl2", attributes) ?? this.atlas.getContext("webgl", attributes);
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return;
    const program = gl.createProgram();
    if (!program) return;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type);
      if (!shader) return;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) { console.warn("live orb:", gl.getShaderInfoLog(shader)); return; }
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, "a");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { console.warn("live orb:", gl.getProgramInfoLog(program)); return; }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.SCISSOR_TEST);
    this.uniforms = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])) as Uniforms;
  }

  get ready(): boolean { return !this.broken && (this.uniforms !== null || (this.gl?.isContextLost() ?? false)); }

  add(orb: Instance): void { this.orbs.add(orb); this.seen?.observe(orb.canvas); this.wake(); }

  remove(orb: Instance): void {
    this.orbs.delete(orb);
    this.seen?.unobserve(orb.canvas);
    orb.canvas.width = orb.canvas.height = 0;
    if (this.orbs.size) return;
    // Nothing left to draw: no frame is asked for, and the atlas gives its memory back. The context is kept.
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.atlas.width = this.atlas.height = 1;
  }

  wake(): void {
    if (this.frame || document.hidden || this.broken || !this.uniforms || !this.orbs.size) return;
    this.last = 0;
    this.frame = requestAnimationFrame(this.tick);
  }

  private scale(): number {
    return Math.min(devicePixelRatio || 1, 2) * ([1, 0.8, 0.66, 0.66][this.quality] ?? 0.66);
  }

  private setLive(orb: Instance, live: boolean): void {
    if (orb.live === live) return;
    orb.live = live;
    orb.options.onLive(live);
  }

  /* Long frames: less resolution first, then the small orbs at half rate. It comes back slowly. If drawing less did
     not help, something else is setting the pace (low power mode, a busy page): go back to full and stop trying. */
  private adapt(dt: number): void {
    this.interval += (dt * 1000 - this.interval) * 0.05;
    this.rest = Math.max(0, this.rest - dt);
    if (this.rest > 0) return;
    if (this.interval > 21) { this.slowFor += dt; this.fastFor = 0; }
    else if (this.interval < 17.6) { this.fastFor += dt; this.slowFor = 0; }
    let next = this.quality;
    if (this.slowFor > 1.5) {
      this.slowFor = 0;
      if (this.quality > 0 && this.interval > this.before * 0.92) { next = 0; this.rest = 30; }
      else if (this.quality < 3) { this.before = this.interval; next++; }
    }
    if (this.fastFor > 8 && this.quality > 0) { this.fastFor = 0; next--; }
    if (next !== this.quality) { this.quality = next; for (const o of this.orbs) o.dirty = true; }
  }

  private run(now: number): void {
    this.frame = 0;
    if (document.hidden || !this.uniforms) return;
    // A 120Hz screen is drawn at 60: the motion is slow and the saving is half.
    if (this.last && now - this.last < 13) { this.frame = requestAnimationFrame(this.tick); return; }
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.05) : 1 / 60;
    if (this.last) this.adapt((now - this.last) / 1000 > 0.2 ? 1 / 60 : (now - this.last) / 1000);
    this.last = now;
    this.count++;
    const drawn: Instance[] = [];
    let busy = false;
    let turn = 0;
    for (const orb of this.orbs) {
      turn++;
      if (!orb.visible) continue;
      busy = true;
      // Hidden by CSS (an orbit not yet opened) is as good as off screen, once it holds a frame.
      if (orb.live && !orb.dirty && orb.canvas.checkVisibility?.({ visibilityProperty: true }) === false) continue;
      orb.owed += dt;
      if (this.quality >= 3 && orb.size < 200 && !orb.dirty && (this.count + turn) % 2) continue;
      this.step(orb, Math.min(orb.owed, 0.05));
      orb.owed = 0;
      drawn.push(orb);
    }
    if (drawn.length) this.draw(drawn);
    if (busy) this.frame = requestAnimationFrame(this.tick);
  }

  /** Anything unforeseen: every picture stands in again, and this page draws no more. */
  private readonly tick = (now: number): void => {
    try {
      this.run(now);
    } catch (error) {
      console.warn("live orb:", error);
      this.broken = true;
      for (const orb of this.orbs) this.setLive(orb, false);
    }
  };

  private step(orb: Instance, dt: number): void {
    orb.time += dt;
    if (orb.change) {
      orb.change.at = Math.min(1, orb.change.at + dt / CHANGE_SECONDS);
      orb.look = between(orb.change.from, orb.change.to, orb.change.at);
      if (orb.change.at === 1) orb.change = null;
    }
    const radius = orb.size / 2;
    // The surface leans towards a near pointer.
    let target: Vec3 = [0, 0, 0];
    if (orb.point) {
      const x = orb.point.x / radius;
      const y = -orb.point.y / radius;
      const far = Math.hypot(x, y);
      const near = far < 1.15 ? Math.min(1, 0.35 + far * 0.75) : Math.max(0, 1 - (far - 1.15) / 1.3);
      const length = Math.hypot(x, y, 0.3) || 1;
      const strength = 0.088 * near * near * (3 - 2 * near);
      target = [(x / length) * strength, (y / length) * strength, (0.3 / length) * strength];
    }
    orb.bulge.forEach((spring, i) => { spring.target = target[i]!; spring.step(dt); });
    // Carried glass lags behind and draws out along the way.
    const sx = orb.carried[0] * 0.00008;
    const sy = -orb.carried[1] * 0.00008;
    const long = Math.hypot(sx, sy);
    const cap = long > 0.11 ? 0.11 / long : 1;
    orb.stretch[0].target = sx * cap;
    orb.stretch[1].target = sy * cap;
    orb.stretch[0].step(dt);
    orb.stretch[1].step(dt);
    for (const r of orb.ripples) r.age += dt;
    orb.ripples = orb.ripples.filter((r) => r.age < 2.2);
  }

  private draw(orbs: Instance[]): void {
    const gl = this.gl!;
    const scale = this.scale();
    // Shelf packing, largest first.
    const items = orbs
      .map((orb) => ({ orb, px: Math.max(2, Math.min(1536, Math.round(orb.size * 1.25 * (orb.size < 200 && this.quality >= 2 ? scale * 0.85 : scale)))), x: 0, y: 0 }))
      .sort((a, b) => b.px - a.px);
    let x = 0, y = 0, row = 0, width = 0;
    for (const item of items) {
      if (x + item.px > 2048) { x = 0; y += row + 2; row = 0; }
      item.x = x;
      item.y = y;
      x += item.px + 2;
      row = Math.max(row, item.px);
      width = Math.max(width, x);
    }
    const height = y + row;
    if (this.atlas.width < width || this.atlas.height < height) {
      this.atlas.width = Math.max(this.atlas.width, width);
      this.atlas.height = Math.max(this.atlas.height, height);
    }
    gl.viewport(0, 0, this.atlas.width, this.atlas.height);
    gl.scissor(0, 0, this.atlas.width, this.atlas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const item of items) {
      gl.viewport(item.x, item.y, item.px, item.px);
      gl.scissor(item.x, item.y, item.px, item.px);
      this.uniform(item.orb, item.x, item.y, item.px);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    for (const { orb, px, x: ax, y: ay } of items) {
      // Both sides: a new canvas is already 300 wide, but only 150 high.
      if (orb.canvas.width !== px || orb.canvas.height !== px) orb.canvas.width = orb.canvas.height = px;
      orb.ctx.globalCompositeOperation = "copy";
      orb.ctx.drawImage(this.atlas, ax, this.atlas.height - ay - px, px, px, 0, 0, px, px);
      orb.dirty = false;
      this.setLive(orb, true);
    }
  }

  private uniform(orb: Instance, x: number, y: number, px: number): void {
    const gl = this.gl!;
    const u = this.uniforms!;
    const look = orb.look;
    const time = orb.time;
    const T = look.t;
    const live = 1 - Math.exp(-time / 6);
    const n = (channel: number): number => drift(time, channel, orb.options.seed);
    const base = 0.72 + T * 0.13;
    const fold = (uAx: WebGLUniformLocation | null, uTn: WebGLUniformLocation | null, angle: number, tilt: number): void => {
      gl.uniform3f(uAx, Math.cos(angle) * Math.cos(tilt), Math.sin(angle) * Math.cos(tilt), Math.sin(tilt));
      gl.uniform3f(uTn, -Math.sin(angle), Math.cos(angle), 0);
    };
    // The two folds wander on their own, so they close on each other and draw apart.
    fold(u.uAxA, u.uTnA, base + 0.5 * n(1), 0.09 * n(2));
    fold(u.uAxB, u.uTnB, base + 0.5 * n(3), 0.09 * n(4));
    gl.uniform4f(u.uFoldA, 0.52 + 0.05 * n(5), T + 1.25 * n(6), 0.095 + 0.028 * n(7), look.fold * (1 + 0.06 * live + 0.22 * n(8)));
    gl.uniform4f(u.uFoldB, 0.57 + 0.04 * n(9), -T + 1.25 * n(10), 0.11 + 0.028 * n(11), look.fold * (1 + 0.22 * live + 0.22 * n(12)));
    gl.uniform4f(u.uStrand, 0.17 + 0.085 * n(13), 0.15 + 0.085 * n(14), 1.3 + time * 0.41, 4.2 - time * 0.353);
    gl.uniform4f(u.uW, T + time * 0.263, T * 0.7 + time * 0.171, T * 1.3 + time * 0.337, T * 0.6 - time * 0.149);
    gl.uniform3f(u.uWarpWas, 1.7, 4.1, 2.9);
    gl.uniform3f(u.uWarpNow, 1.7 + time * 0.187, 4.1 - time * 0.139, 2.9 + time * 0.113);
    // The drop breathes: its outline swells one way, then another.
    gl.uniform4f(u.uShape, 0.011 * n(15), 0.011 * n(16), 0.0055 * n(17), 0.0055 * n(18));
    const [bx, by, bz] = [orb.bulge[0].value, orb.bulge[1].value, orb.bulge[2].value];
    const bulge = Math.hypot(bx, by, bz);
    gl.uniform4f(u.uPtr, bulge ? bx / bulge : 0, bulge ? by / bulge : 0, bulge ? bz / bulge : 1, bulge > 0.0004 ? bulge : 0);
    const sx = orb.stretch[0].value;
    const sy = orb.stretch[1].value;
    const s = Math.min(0.13, Math.hypot(sx, sy));
    const cx = s ? sx / Math.hypot(sx, sy) : 1;
    const cy = s ? sy / Math.hypot(sx, sy) : 0;
    const along = 1 / (1 + s);
    const across = 1 / (1 - s * 0.55);
    gl.uniform4f(u.uStretch, along * cx * cx + across * cy * cy, (along - across) * cx * cy, (along - across) * cx * cy, along * cy * cy + across * cx * cx);
    gl.uniform2f(u.uLean, bx * 0.22 - sx * 0.3, by * 0.22 - sy * 0.3);
    const amps: [number, number] = [0, 0];
    ([u.uRip0, u.uRip1] as const).forEach((location, i) => {
      const r = orb.ripples[i];
      if (!r) return;
      gl.uniform4f(location, r.x, r.y, r.z, r.age);
      amps[i] = 0.044 * Math.min(1, r.age / 0.09) * Math.exp(-r.age * 1.7) * Math.min(1, (2.2 - r.age) * 2);
    });
    gl.uniform2f(u.uRipAmp, amps[0], amps[1]);
    gl.uniform3f(u.A, ...(look.a as [number, number, number]));
    gl.uniform3f(u.B, ...(look.b as [number, number, number]));
    gl.uniform3f(u.D, ...(look.d as [number, number, number]));
    gl.uniform4f(u.uMat, look.thk + 0.06 * n(19), look.rim, look.ph + 0.11 * n(20), look.sat);
    // The highlights belong to the room: this frame never moves.
    gl.uniform4f(u.uFixed, Math.cos(base), Math.sin(base), T, T + 0.6 * n(21) + 0.25 * n(22));
    gl.uniform1f(u.uLive, live);
    gl.uniform1f(u.uAmp, look.amp);
    gl.uniform3f(u.uView, x, y, px);
  }
}

let stage: Stage | null = null;

/** Null where WebGL cannot draw: keep showing the picture. */
export function createLiveOrb(canvas: HTMLCanvasElement, options: LiveOrbOptions): LiveOrb | null {
  stage ??= new Stage();
  const shared = stage;
  const ctx = shared.ready ? canvas.getContext("2d") : null;
  if (!ctx) return null;
  const orb: Instance = {
    canvas, ctx, options, size: options.size, look: LOOKS[options.look], change: null,
    time: 0, owed: 0, visible: true, live: false, dirty: true, point: null,
    bulge: [new Spring(7.5), new Spring(7.5), new Spring(7.5)],
    stretch: [new Spring(13, 0.82), new Spring(13, 0.82)],
    carried: [0, 0], ripples: [],
  };
  shared.add(orb);
  return {
    setLook(look) { orb.change = { from: orb.look, to: LOOKS[look], at: 0 }; orb.dirty = true; shared.wake(); },
    resize(size) { if (size !== orb.size) { orb.size = size; orb.dirty = true; shared.wake(); } },
    setVelocity(vx, vy) { orb.carried = [vx, vy]; shared.wake(); },
    pointer(point) { orb.point = point; shared.wake(); },
    press(x, y) {
      let px = (x / orb.size) * 2;
      let py = (-y / orb.size) * 2;
      const far = Math.hypot(px, py);
      if (far > 0.92) { px *= 0.92 / far; py *= 0.92 / far; }
      orb.ripples.push({ x: px, y: py, z: Math.sqrt(Math.max(0, 1 - px * px - py * py)), age: 0 });
      if (orb.ripples.length > 2) orb.ripples.shift();
      shared.wake();
    },
    destroy() { shared.remove(orb); },
  };
}
