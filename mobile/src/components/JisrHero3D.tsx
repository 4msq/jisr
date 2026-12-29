import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

export type Hero3DMood = 'online' | 'active' | 'idle' | 'warning';

interface JisrHero3DProps {
  mood: Hero3DMood;
  className?: string;
}

const MOOD_COLORS: Record<
  Hero3DMood,
  { core: number; wire: number; ring1: number; ring2: number; ring3: number; light1: number; light2: number }
> = {
  online: {
    core: 0x0ea5e9,
    wire: 0x67e8f9,
    ring1: 0x38bdf8,
    ring2: 0x34d399,
    ring3: 0xf5c451,
    light1: 0x38bdf8,
    light2: 0x10b981,
  },
  active: {
    core: 0x3b82f6,
    wire: 0x93c5fd,
    ring1: 0x60a5fa,
    ring2: 0xa78bfa,
    ring3: 0x38bdf8,
    light1: 0x60a5fa,
    light2: 0xc084fc,
  },
  idle: {
    core: 0x1e3a8a,
    wire: 0x64748b,
    ring1: 0x38bdf8,
    ring2: 0x818cf8,
    ring3: 0xf5c451,
    light1: 0x38bdf8,
    light2: 0x6366f1,
  },
  warning: {
    core: 0xd97706,
    wire: 0xfde68a,
    ring1: 0xf59e0b,
    ring2: 0xfb7185,
    ring3: 0x38bdf8,
    light1: 0xf59e0b,
    light2: 0xf43f5e,
  },
};

export const JisrHero3D: React.FC<JisrHero3DProps> = ({ mood, className = '' }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const moodRef = useRef<Hero3DMood>(mood);
  moodRef.current = mood;
  const [webglFailed, setWebglFailed] = useState(false);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.25;

    const canvas = renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    container.innerHTML = '';
    container.appendChild(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
    camera.position.set(0, 0.15, 6.2);

    const palette = MOOD_COLORS[moodRef.current];

    // Lighting rig
    const ambient = new THREE.AmbientLight(0xdbeafe, 0.85);
    scene.add(ambient);

    const keyLight = new THREE.PointLight(palette.light1, 18, 22);
    keyLight.position.set(3.2, 2.8, 4.2);
    scene.add(keyLight);

    const rimLight = new THREE.PointLight(palette.light2, 14, 22);
    rimLight.position.set(-3.4, -2.2, 3.0);
    scene.add(rimLight);

    const goldAccentLight = new THREE.PointLight(0xf5c451, 8, 16);
    goldAccentLight.position.set(0.4, 3.6, -2.0);
    scene.add(goldAccentLight);

    // Master assembly pushed slightly to the left (RTL visual balance so Arabic typography breathes on the right)
    const rig = new THREE.Group();
    rig.position.set(-1.35, 0.05, 0);
    scene.add(rig);

    // 1. Inner Faceted Neural Core
    const coreGeo = new THREE.IcosahedronGeometry(1.02, 1);
    const coreMat = new THREE.MeshPhysicalMaterial({
      color: palette.core,
      emissive: palette.core,
      emissiveIntensity: 0.38,
      roughness: 0.18,
      metalness: 0.65,
      transmission: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.1,
      flatShading: true,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    rig.add(coreMesh);

    // 2. Crystalline Wireframe Cage around Core
    const cageGeo = new THREE.IcosahedronGeometry(1.22, 1);
    const cageEdges = new THREE.EdgesGeometry(cageGeo);
    const cageMat = new THREE.LineBasicMaterial({
      color: palette.wire,
      transparent: true,
      opacity: 0.42,
    });
    const cageLines = new THREE.LineSegments(cageEdges, cageMat);
    rig.add(cageLines);

    // 3. Precision Gyroscope Orbital Rings (Triad: Computer, AI, Finance)
    const ring1Geo = new THREE.TorusGeometry(1.75, 0.022, 16, 120);
    const ring1Mat = new THREE.MeshStandardMaterial({
      color: palette.ring1,
      emissive: palette.ring1,
      emissiveIntensity: 0.75,
      metalness: 0.85,
      roughness: 0.15,
    });
    const ring1 = new THREE.Mesh(ring1Geo, ring1Mat);
    ring1.rotation.set(Math.PI * 0.36, Math.PI * 0.12, 0);
    rig.add(ring1);

    const ring2Geo = new THREE.TorusGeometry(2.12, 0.016, 14, 120);
    const ring2Mat = new THREE.MeshStandardMaterial({
      color: palette.ring2,
      emissive: palette.ring2,
      emissiveIntensity: 0.65,
      metalness: 0.8,
      roughness: 0.2,
    });
    const ring2 = new THREE.Mesh(ring2Geo, ring2Mat);
    ring2.rotation.set(-Math.PI * 0.28, Math.PI * 0.38, 0.2);
    rig.add(ring2);

    const ring3Geo = new THREE.TorusGeometry(2.48, 0.012, 12, 120);
    const ring3Mat = new THREE.MeshStandardMaterial({
      color: palette.ring3,
      emissive: palette.ring3,
      emissiveIntensity: 0.55,
      metalness: 0.9,
      roughness: 0.15,
    });
    const ring3 = new THREE.Mesh(ring3Geo, ring3Mat);
    ring3.rotation.set(Math.PI * 0.52, -Math.PI * 0.24, 0.4);
    rig.add(ring3);

    // Orbiting luminous satellite nodes attached to the rings
    const nodeGeo = new THREE.SphereGeometry(0.075, 16, 16);
    const node1 = new THREE.Mesh(
      nodeGeo,
      new THREE.MeshBasicMaterial({ color: 0x7dd3fc })
    );
    node1.position.set(1.75, 0, 0);
    ring1.add(node1);

    const node2 = new THREE.Mesh(
      nodeGeo,
      new THREE.MeshBasicMaterial({ color: 0x6ee7b7 })
    );
    node2.position.set(0, 2.12, 0);
    ring2.add(node2);

    const node3 = new THREE.Mesh(
      nodeGeo,
      new THREE.MeshBasicMaterial({ color: 0xfde68a })
    );
    node3.position.set(-2.48, 0, 0);
    ring3.add(node3);

    // 4. Volumetric Neural Particle Constellation
    const particleCount = 190;
    const positions = new Float32Array(particleCount * 3);
    const colors = new Float32Array(particleCount * 3);
    const c1 = new THREE.Color(0x38bdf8);
    const c2 = new THREE.Color(0x34d399);
    const c3 = new THREE.Color(0xf5c451);

    for (let i = 0; i < particleCount; i++) {
      const r = 1.9 + Math.random() * 4.4;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta) * 1.45;
      positions[i * 3 + 1] = r * Math.cos(phi) * 0.85;
      positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta) - 0.6;

      const pick = i % 3 === 0 ? c1 : i % 3 === 1 ? c2 : c3;
      colors[i * 3] = pick.r;
      colors[i * 3 + 1] = pick.g;
      colors[i * 3 + 2] = pick.b;
    }

    const particlesGeo = new THREE.BufferGeometry();
    particlesGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    particlesGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const particlesMat = new THREE.PointsMaterial({
      size: 0.055,
      vertexColors: true,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const particles = new THREE.Points(particlesGeo, particlesMat);
    scene.add(particles);

    // Responsive sizing
    const resize = () => {
      if (!container) return;
      const w = Math.max(container.clientWidth, 1);
      const h = Math.max(container.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      // Adjust horizontal focal position for narrow phones vs wide viewports
      rig.position.x = w < 460 ? -0.95 : -1.55;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    // Interactive pointer / touch parallax
    let targetRotX = 0;
    let targetRotY = 0;
    const onPointerMove = (e: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      targetRotY = nx * 0.35;
      targetRotX = ny * 0.25;
    };
    const onPointerLeave = () => {
      targetRotX = 0;
      targetRotY = 0;
    };
    container.addEventListener('pointermove', onPointerMove, { passive: true });
    container.addEventListener('pointerleave', onPointerLeave, { passive: true });

    // Smooth color lerping targets
    const targetCoreCol = new THREE.Color(palette.core);
    const targetLight1 = new THREE.Color(palette.light1);
    const targetLight2 = new THREE.Color(palette.light2);
    const targetRing1 = new THREE.Color(palette.ring1);

    let rafId = 0;
    let running = true;
    const clock = new THREE.Clock();

    const animate = () => {
      if (!running) return;
      rafId = requestAnimationFrame(animate);
      if (document.hidden) return;

      const t = clock.getElapsedTime();
      const curPalette = MOOD_COLORS[moodRef.current];
      targetCoreCol.setHex(curPalette.core);
      targetLight1.setHex(curPalette.light1);
      targetLight2.setHex(curPalette.light2);
      targetRing1.setHex(curPalette.ring1);

      coreMat.color.lerp(targetCoreCol, 0.04);
      coreMat.emissive.lerp(targetCoreCol, 0.04);
      keyLight.color.lerp(targetLight1, 0.04);
      rimLight.color.lerp(targetLight2, 0.04);
      ring1Mat.color.lerp(targetRing1, 0.04);
      ring1Mat.emissive.lerp(targetRing1, 0.04);

      // Organic breathing & rotation
      const breath = 1 + Math.sin(t * 1.8) * 0.045;
      coreMesh.scale.setScalar(breath);
      coreMesh.rotation.y = t * 0.32;
      coreMesh.rotation.x = Math.sin(t * 0.45) * 0.28;

      cageLines.rotation.y = -t * 0.22;
      cageLines.rotation.z = t * 0.14;

      ring1.rotation.z = t * 0.55;
      ring2.rotation.z = -t * 0.38;
      ring3.rotation.z = t * 0.24;

      particles.rotation.y = t * 0.045;
      particles.rotation.x = Math.sin(t * 0.18) * 0.08;

      // Damped pointer tilt
      rig.rotation.y += (targetRotY - rig.rotation.y) * 0.06;
      rig.rotation.x += (targetRotX - rig.rotation.x) * 0.06;
      rig.position.y = Math.sin(t * 1.1) * 0.09;

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      running = false;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerleave', onPointerLeave);
      coreGeo.dispose();
      coreMat.dispose();
      cageGeo.dispose();
      cageEdges.dispose();
      cageMat.dispose();
      ring1Geo.dispose();
      ring1Mat.dispose();
      ring2Geo.dispose();
      ring2Mat.dispose();
      ring3Geo.dispose();
      ring3Mat.dispose();
      nodeGeo.dispose();
      particlesGeo.dispose();
      particlesMat.dispose();
      renderer.dispose();
    };
  }, []);

  if (webglFailed) {
    return (
      <div className={`jisr-hero-3d-fallback ${className}`} aria-hidden="true">
        <span className="hero-3d-orb-a" />
        <span className="hero-3d-orb-b" />
      </div>
    );
  }

  return <div ref={hostRef} className={`jisr-hero-3d-canvas ${className}`} aria-hidden="true" />;
};
