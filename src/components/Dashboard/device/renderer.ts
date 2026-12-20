import type { Finish } from "../../../lib/deviceFinish";
import { buildModel, stride } from "./mesh";
import { artwork } from "./artwork";

const vertexShader = `
attribute vec3 position, normal, color;
attribute vec2 surface, uv;
uniform vec2 angle;
uniform vec3 projection;
varying vec3 N, base, world, P;
varying vec2 material, st;
mat2 rotate(float a) { return mat2(cos(a),sin(a),-sin(a),cos(a)); }
vec3 turn(vec3 p){
  p.xz=rotate(-angle.x)*p.xz;
  p.yz=rotate(angle.y)*p.yz;
  return p;
}
void main(){
  P=position;
  world=turn(position);
  N=turn(normal); base=color; material=surface; st=uv;
  gl_Position=vec4((world.xy+vec2(0.,projection.z))*projection.xy,-world.z*.01,1.-world.z/370.);
}`;
const fragmentShader = `
precision highp float;
varying vec3 N, base, world, P;
varying vec2 material, st;
uniform sampler2D sheet;
void main(){
  vec3 n=normalize(N), eye=normalize(vec3(0.,0.,370.)-world);
  vec3 r=reflect(-eye,n);
  vec3 key=normalize(vec3(-.5,.84,.73));
  float s=material.x, opacity=material.y;
  vec3 pigment=base;
  if(st.x>=0.){
    vec4 printColor=texture2D(sheet,st);
    if(printColor.a<.33) discard;
    pigment=printColor.rgb;
  }
  // Soft studio sources and a narrow highlight along the case molding.
  float lambert=max(0.,dot(n,key));
  vec3 left=normalize(vec3(-.84,.52,-.22));
  vec3 right=normalize(vec3(.74,.52,.31));
  float soft=pow(max(0.,dot(r,key)),6.);
  float strip=pow(max(0.,dot(r,right)),8.);
  float back=pow(max(0.,dot(r,left)),9.);
  float fres=pow(1.-clamp(dot(n,eye),0.,1.),1.6);
  vec3 sky=vec3(.87,.926,1.);
  vec3 warm=vec3(1.,.84,.65);
  float relief=dot(world,vec3(-.52,1.1,-.28))/46.;
  float diffuse=.57+.105*n.y+.37*lambert+.13*n.z+.125*relief;
  vec3 lit=pigment*diffuse;
  float sheen=(.5+.5*clamp(relief,-1.,1.));
  lit+=abs(s)*(.34*warm*soft+.53*sky*strip+.57*sky*back+.69*sky*fres);
  lit+=vec3(.015,.021,.033)*(1.-n.z)*.62;
  // Contact on the shell around the keys and the LCD gasket.
  vec2 q=abs(P.xy-vec2(-6.6,4.2))-vec2(17.5,9.25);
  float sdf=length(max(q,0.))+min(max(q.x,q.y),0.)-2.5;
  float pad=length(P.xy-vec2(25.9,4.2))-11.18;
  float sep=min(min(pad,sdf),length(P.xy-vec2(40.,-4.1))-3.72);
  if(P.z>9.&&P.z<12.15)lit*=.79+.21*smoothstep(-.4,1.2,sep);
  if(P.z>12.85&&st.x<0.){
    float d=distance(P.xy,vec2(25.9,4.2));
    lit*=.92+.19*smoothstep(-6.,15.,P.y);
    lit+=vec3(.2,.15,.11)*smoothstep(8.7,11.2,d)*smoothstep(2.,11.,P.y);
    lit+=vec3(.068,.041,.013)*max(0.,1.-d*.26);
  }
  if(P.z>12.85&&st.x<0.&&pigment.r>.9){
    vec3 fill=vec3(1.,.452,.035)*(.9+.13*n.z+.04*relief);
    lit=mix(lit,fill,.67*clamp(n.z,0.,1.));
    lit+=.075*warm*smoothstep(4.,15.,P.y);
  }
  if(P.z<1.&&P.z>-.7&&P.y<0.)lit*=.84;
  lit-=.68*max(lit-.92,vec3(0.));
  if(st.x>=0.) lit=pigment*(.96+.04*diffuse);
  if(s<0.){
    float haze=smoothstep(.22,.95,st.y*2.+.72-st.x*1.17);
    lit=pigment+.052*soft+.043*haze;
  }
  if(opacity<1.){
    float slant=world.x-world.y*.52+n.x*46.;
    float band=1.-smoothstep(-2.,12.,abs(slant+12.));
    float line=1.-smoothstep(.15,.83,abs(slant+6.6));
    float grazing=smoothstep(.78,.97,abs(dot(normalize(vec3(.38,.93,.1)),r)));
    float shell=.065*band+.035*line+.15*grazing+.32*strip+.36*back;
    opacity=clamp(opacity*.61+shell+.64*fres,.04,.96);
    lit=mix(vec3(.70,.80,.87),vec3(.99,1.,1.),min(.95,.36+shell+fres*.5+sheen*.2));
  }
  gl_FragColor=vec4(lit,opacity);
}`;

// One static vertex buffer, one artwork texture, one draw per opaque or clear pass.
export function renderer(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("webgl", {
    antialias: true,
    alpha: true,
    powerPreference: "low-power",
  });
  if (!context) throw Error("WebGL unavailable");
  const gl = context;
  const program = gl.createProgram()!;
  const buffer = gl.createBuffer();
  const texture = gl.createTexture();
  function dispose() {
    gl.deleteTexture(texture);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  }
  function compile(kind: number, source: string) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  compile(gl.VERTEX_SHADER, vertexShader);
  compile(gl.FRAGMENT_SHADER, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const reason = gl.getProgramInfoLog(program);
    dispose();
    throw Error(reason ?? "3D program unavailable");
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  let offset = 0;
  for (const name of ["position", "normal", "color", "surface", "uv"]) {
    const size = name === "surface" || name === "uv" ? 2 : 3;
    const location = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride * 4, offset * 4);
    offset += size;
  }
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const angle = gl.getUniformLocation(program, "angle");
  const projection = gl.getUniformLocation(program, "projection");
  let total = 0,
    opaque = 0;
  return {
    dispose,
    load(finish: Finish) {
      const { data, opaqueCount } = buildModel(finish);
      total = data.length / stride;
      opaque = opaqueCount;
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, artwork(finish));
      gl.generateMipmap(gl.TEXTURE_2D);
    },
    draw(yaw: number, pitch: number, lift: number) {
      const { width: w, height: h } = canvas;
      gl.viewport(0, 0, w, h);
      // Allow room for the corners as a manual turn tilts the long axis.
      const turn = Math.abs(Math.sin(yaw));
      const tilt = Math.abs(Math.sin(pitch));
      const scale = Math.min(w / 117, h / (59 + 36 * tilt * turn + 18 * turn + 13 * tilt));
      gl.uniform3f(projection, (2 * scale) / w, (2 * scale) / h, 1.15 + lift * 1.14);
      gl.uniform2f(angle, yaw, pitch);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, opaque);
      if (total > opaque) {
        gl.enable(gl.BLEND);
        gl.drawArrays(gl.TRIANGLES, opaque, total - opaque);
        gl.disable(gl.BLEND);
      }
    },
  };
}
