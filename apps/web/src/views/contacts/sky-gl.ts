/**
 * A very small WebGL2 renderer: a baked night sky, soft point stars in an HDR buffer and a gentle bloom. Everything is
 * worked out here; nothing is loaded. Names are never drawn here, only light.
 */

const QUAD_VS = `#version 300 es
void main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}`;

const NOISE = `
float h31(vec3 p){p=fract(p*.3183099+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float n3(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);
 return mix(mix(mix(h31(i),h31(i+vec3(1,0,0)),f.x),mix(h31(i+vec3(0,1,0)),h31(i+vec3(1,1,0)),f.x),f.y),
            mix(mix(h31(i+vec3(0,0,1)),h31(i+vec3(1,0,1)),f.x),mix(h31(i+vec3(0,1,1)),h31(i+vec3(1,1,1)),f.x),f.y),f.z);}
float fbm(vec3 p){float a=.5,s=0.;for(int i=0;i<6;i++){s+=a*n3(p);p=p*2.03+vec3(1.7,9.2,3.1);a*=.52;}return s;}`;

/* The Milky Way, drawn once into a picture of the whole sphere. */
const BAKE_FS = `#version 300 es
precision highp float; out vec4 o; uniform vec2 uS;
${NOISE}
void main(){
 vec2 u=gl_FragCoord.xy/uS; float lon=(u.x-.5)*6.2831853, lat=(u.y-.5)*3.14159265;
 vec3 d=vec3(cos(lat)*sin(lon), sin(lat), cos(lat)*cos(lon));
 vec3 pole=normalize(vec3(-.46,.885,.02)); float h=dot(d,pole);
 float core=max(0.,dot(d,normalize(vec3(.62,.36,.70))));
 float w=fbm(d*3.1)-.5, w2=fbm(d*7.3+4.)-.5;
 float band=exp(-pow((h+w*.16)/.17,2.));
 float wide=exp(-pow(h/.42,2.));
 float clouds=pow(fbm(d*9.+w*2.5),2.2)*3.1;
 float fine=pow(fbm(d*31.+w2*3.),3.)*3.4;
 float lane=smoothstep(.47,.72,fbm(d*11.+vec3(w*4.,w2*4.,1.)))*exp(-pow((h+w2*.12+.015)/.075,2.));
 float lane2=smoothstep(.55,.8,fbm(d*23.+w*5.))*band;
 float bulge=pow(core,9.);
 vec3 cool=vec3(.34,.42,.66), warm=vec3(.80,.62,.46), rose=vec3(.62,.33,.46);
 vec3 c=mix(cool,warm,clamp(bulge*1.5+w*.7,0.,1.))*band*(clouds*.17+fine*.085)*(.55+bulge*1.5);
 c+=rose*band*pow(max(0.,fbm(d*5.+9.)-.52),1.5)*.9;
 c*=1.75*(1.-clamp(lane*.92+lane2*.6,0.,.94));
 c+=vec3(.014,.018,.040)*wide;
 vec3 g=d*620.; float s=h31(floor(g)); float st=step(.9925-band*.02,s)*smoothstep(.5,.1,length(fract(g)-.5));
 c+=mix(vec3(.7,.8,1.),vec3(1.,.86,.7),h31(floor(g)+3.))*st*(.06+.30*h31(floor(g)+7.))*(.35+band)*(1.-lane*.8);
 c+=vec3(.012,.030,.040)*exp(-pow((d.y+.30)/.16,2.))+vec3(.024,.012,.036)*exp(-pow((d.y+.2)/.30,2.));
 o=vec4(sqrt(clamp(c,0.,1.)),1.);
}`;

const SKY_FS = `#version 300 es
precision highp float; out vec4 o; uniform sampler2D uT; uniform vec2 uS, uC; uniform float uF, uDim; uniform mat3 uR;
void main(){
 vec2 p=gl_FragCoord.xy/uS;
 vec3 d=normalize(uR*vec3((p.x*uS.x-uC.x)/uF, (p.y*uS.y-uC.y)/uF, 1.));
 vec2 u=vec2(atan(d.x,d.z)/6.2831853+.5, asin(clamp(d.y,-1.,1.))/3.14159265+.5);
 vec3 c=textureGrad(uT,u,vec2(1./2048.,0.),vec2(0.,1./1024.)).rgb; o=vec4(c*c*uDim,1.);
}`;

/* A point's size is in world units, or in CSS px when it is negative. */
const POINT_VS = `#version 300 es
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aCol; layout(location=2) in vec3 aDat;
uniform mat4 uVP; uniform float uDpr,uTime,uDim,uMax;
out vec3 vCol; out float vA;
void main(){
 gl_Position=uVP*vec4(aPos,1.);
 float px=aDat.x, a=aDat.y;
 if(aDat.z>0.) a*=.82+.18*sin(uTime*(.5+fract(aDat.z*7.13))+aDat.z*40.);
 px*=uDpr; if(px<1.5){a*=px/1.5;px=1.5;}
 if(px>uMax){a*=uMax/px;px=uMax;}
 gl_PointSize=px; vCol=aCol; vA=a*uDim;
}`;

const POINT_FS = `#version 300 es
precision highp float; in vec3 vCol; in float vA; out vec4 o; uniform int uStar;
void main(){
 vec2 d=gl_PointCoord*2.-1.; float r2=dot(d,d); if(r2>1.) discard; float r=sqrt(r2);
 if(uStar==1){ float core=exp(-r2*110.), mid=exp(-r2*18.)*.34, halo=pow(max(0.,1.-r),3.)*.2;
  o=vec4((vCol*(mid+halo)+mix(vCol,vec3(1.),.75)*core*2.6)*vA,1.); return; }
 o=vec4(vCol*exp(-r2*4.5)*(1.-r2)*vA,1.);
}`;

const BLUR_FS = `#version 300 es
precision highp float; uniform sampler2D uT; uniform vec2 uD; uniform vec2 uS; out vec4 o;
void main(){ vec2 u=gl_FragCoord.xy/uS; vec3 c=texture(uT,u).rgb*.227;
 c+=(texture(uT,u+uD*1.385).rgb+texture(uT,u-uD*1.385).rgb)*.316; c+=(texture(uT,u+uD*3.23).rgb+texture(uT,u-uD*3.23).rgb)*.070; o=vec4(c,1.); }`;

const OUT_FS = `#version 300 es
precision highp float; uniform sampler2D uT,uB; uniform vec2 uS; out vec4 o;
void main(){ vec2 u=gl_FragCoord.xy/uS; vec3 c=texture(uT,u).rgb+texture(uB,u).rgb*.45;
 vec3 m=1.-exp(-c*1.25); m=pow(m,vec3(1.04));
 float n=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5;
 o=vec4(m+n/255.,1.); }`;

/** position (3), colour (3), size, alpha, twinkle phase. */
export const POINT = 9;

interface Program { p: WebGLProgram; u: (name: string) => WebGLUniformLocation | null }
interface Target { t: WebGLTexture; f: WebGLFramebuffer; w: number; h: number }
export interface Cloud { put: (data: Float32Array, count: number) => void; draw: () => void }
export interface View { matrix: Float32Array; time: number; dim: number; star: boolean }
export interface Backdrop { rotation: Float32Array; cx: number; cy: number; f: number; dim: number; height: number }

export interface SkyGl {
  resize: (width: number, height: number, ratio: number) => void;
  cloud: (data: Float32Array, dynamic?: boolean) => Cloud;
  begin: (back: Backdrop) => void;
  points: (cloud: Cloud, view: View) => void;
  end: () => void;
  destroy: () => void;
}

/** Null where WebGL 2 cannot draw this: the sky is then left still. */
export function createSkyGl(canvas: HTMLCanvasElement): SkyGl | null {
  const context = canvas.getContext("webgl2", { antialias: false, alpha: false, depth: false, powerPreference: "low-power" });
  if (!context || context.isContextLost()) return null;
  const gl: WebGL2RenderingContext = context;
  const hdr = !!gl.getExtension("EXT_color_buffer_float");
  const empty = gl.createVertexArray();

  const program = (vertex: string, fragment: string): Program => {
    const p = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "the sky's shaders did not link");
    const names = new Map<string, WebGLUniformLocation | null>();
    return { p, u: (name) => { if (!names.has(name)) names.set(name, gl.getUniformLocation(p, name)); return names.get(name)!; } };
  };
  const target = (w: number, h: number, float: boolean, wrap: number = gl.CLAMP_TO_EDGE): Target => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    const high = float && hdr;
    gl.texImage2D(gl.TEXTURE_2D, 0, high ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, high ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, wrap], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) {
      gl.texParameteri(gl.TEXTURE_2D, key, value);
    }
    const f = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, f, w, h };
  };
  const bind = (to: Target | null): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.f : null);
    gl.viewport(0, 0, to ? to.w : canvas.width, to ? to.h : canvas.height);
  };
  const quad = (): void => { gl.bindVertexArray(empty); gl.drawArrays(gl.TRIANGLES, 0, 3); };

  const sky = program(QUAD_VS, SKY_FS), points = program(POINT_VS, POINT_FS), blur = program(QUAD_VS, BLUR_FS), out = program(QUAD_VS, OUT_FS);
  const baked = target(2048, 1024, false, gl.REPEAT);
  const bake = program(QUAD_VS, BAKE_FS);
  bind(baked);
  gl.useProgram(bake.p);
  gl.uniform2f(bake.u("uS"), baked.w, baked.h);
  quad();
  gl.deleteProgram(bake.p);
  const largest = Math.min(480, (gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array)[1]!);

  let ratio = 1;
  let buffers: [Target, Target, Target] | null = null;
  const free = (): void => { for (const b of buffers ?? []) { gl.deleteTexture(b.t); gl.deleteFramebuffer(b.f); } buffers = null; };

  return {
    resize(width, height, dpr) {
      ratio = dpr;
      canvas.width = Math.max(4, Math.round(width * dpr));
      canvas.height = Math.max(4, Math.round(height * dpr));
      free();
      const quarter = (): Target => target(canvas.width >> 2, canvas.height >> 2, true);
      buffers = [target(canvas.width, canvas.height, true), quarter(), quarter()];
    },
    cloud(data, dynamic = false) {
      const array = gl.createVertexArray();
      const buffer = gl.createBuffer();
      gl.bindVertexArray(array);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      for (const [index, size, offset] of [[0, 3, 0], [1, 3, 3], [2, 3, 6]] as const) {
        gl.enableVertexAttribArray(index);
        gl.vertexAttribPointer(index, size, gl.FLOAT, false, POINT * 4, offset * 4);
      }
      let count = data.length / POINT;
      return {
        put(next, n) { gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferSubData(gl.ARRAY_BUFFER, 0, next, 0, n * POINT); count = n; },
        draw() { if (count) { gl.bindVertexArray(array); gl.drawArrays(gl.POINTS, 0, count); } },
      };
    },
    begin(back) {
      bind(buffers![0]);
      gl.disable(gl.BLEND);
      gl.useProgram(sky.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, baked.t);
      gl.uniform1i(sky.u("uT"), 0);
      gl.uniform2f(sky.u("uS"), canvas.width, canvas.height);
      gl.uniform2f(sky.u("uC"), back.cx * ratio, (back.height - back.cy) * ratio);
      gl.uniform1f(sky.u("uF"), back.f * ratio);
      gl.uniform1f(sky.u("uDim"), back.dim);
      gl.uniformMatrix3fv(sky.u("uR"), false, back.rotation);
      quad();
    },
    points(cloud, view) {
      gl.useProgram(points.p);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.uniformMatrix4fv(points.u("uVP"), false, view.matrix);
      gl.uniform1f(points.u("uDpr"), ratio);
      gl.uniform1f(points.u("uTime"), view.time);
      gl.uniform1f(points.u("uDim"), view.dim);
      gl.uniform1f(points.u("uMax"), largest);
      gl.uniform1i(points.u("uStar"), view.star ? 1 : 0);
      cloud.draw();
    },
    end() {
      const [main, first, second] = buffers!;
      gl.disable(gl.BLEND);
      gl.useProgram(blur.p);
      gl.uniform1i(blur.u("uT"), 0);
      gl.activeTexture(gl.TEXTURE0);
      let from = main;
      for (const [to, dx, dy] of [[first, 1.6, 0], [second, 0, 1.6], [first, 3.2, 0], [second, 0, 3.2]] as const) {
        bind(to);
        gl.bindTexture(gl.TEXTURE_2D, from.t);
        gl.uniform2f(blur.u("uD"), dx / to.w, dy / to.h);
        gl.uniform2f(blur.u("uS"), to.w, to.h);
        quad();
        from = to;
      }
      bind(null);
      gl.useProgram(out.p);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, second.t);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, main.t);
      gl.uniform1i(out.u("uT"), 0);
      gl.uniform1i(out.u("uB"), 1);
      gl.uniform2f(out.u("uS"), canvas.width, canvas.height);
      quad();
    },
    destroy() {
      free();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
