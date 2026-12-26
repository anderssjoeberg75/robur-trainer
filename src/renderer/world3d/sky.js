/** Sky dome, sun and haze. */
import * as THREE from './three.js';

export const SUN_DIRECTION = new THREE.Vector3(-0.52, 0.62, 0.59).normalize();
export const HAZE_COLOUR = new THREE.Color('#b9cfe0');

export function createSky(clouds) {
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    uniforms: {
      sun: { value: SUN_DIRECTION },
      haze: { value: HAZE_COLOUR },
      time: { value: 0 },
    },
    defines: clouds ? { CLOUDS: 1 } : {},
    vertexShader: `varying vec3 dir;
      void main(){dir=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader: `varying vec3 dir;uniform vec3 sun,haze;uniform float time;
      float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
      float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
        return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
      float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*n(p);p=p*2.03+7.1;a*=.5;}return s;}
      void main(){
        vec3 d=normalize(dir);float y=max(d.y,0.);
        vec3 c=mix(haze,vec3(.115,.29,.6),pow(smoothstep(0.,.75,y),.62));
        float s=max(dot(d,sun),0.);
        c+=vec3(1.,.82,.55)*(pow(s,900.)*9.+pow(s,24.)*.16+pow(s,4.)*.06);
        #ifdef CLOUDS
        if(d.y>.015){vec2 p=d.xz/(d.y+.12)*1.15+time*.0016;
          float f=fbm(p),g=fbm(p+sun.xz*.16);
          float a=smoothstep(.5,.78,f)*smoothstep(.015,.2,d.y);
          vec3 l=mix(vec3(.63,.69,.77),vec3(1.12,1.08,1.02),clamp(.62+(f-g)*4.,0.,1.));
          c=mix(c,l,a*.88);}
        #endif
        gl_FragColor=vec4(c,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1000, 32, 20), material);
  dome.renderOrder = -10;
  dome.frustumCulled = false;
  return dome;
}
