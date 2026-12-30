
import { Suspense, lazy, useRef, useState, useEffect } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import { Environment } from "@react-three/drei";
import { AnimatePresence, motion } from "framer-motion";
import * as THREE from "three";
import "./Start.css";
import { QRCodeSVG } from "qrcode.react";
const Layer1 = lazy(() => import("../Layer1/Layer1"));
function LockingBolt({
  position,
  rotation = 0,
  unlocked,
}: {
  position: [number, number, number];
  rotation?: number;
  unlocked: boolean;
}) {
  const ref = useRef<THREE.Group>(null);

  useFrame((_, delta) => {
    if (!ref.current) return;

    const distance = unlocked ? 0.7 : 0;

    ref.current.position.x = THREE.MathUtils.damp(
      ref.current.position.x,
      position[0] + Math.cos(rotation) * distance,
      3,
      delta
    );

    ref.current.position.y = THREE.MathUtils.damp(
      ref.current.position.y,
      position[1] + Math.sin(rotation) * distance,
      3,
      delta
    );
  });

  return (
    <group ref={ref} position={position}>
      <mesh castShadow>
        <boxGeometry args={[0.48, 0.2, 0.19]} />
        <meshStandardMaterial
          color="#9ba19e"
          metalness={0.96}
          roughness={0.3}
        />
      </mesh>

      <mesh position={[0, 0, 0.105]}>
        <boxGeometry args={[0.28, 0.24, 0.035]} />
        <meshStandardMaterial
          color="#59615d"
          metalness={0.95}
          roughness={0.25}
        />
      </mesh>
    </group>
  );
}

function CentralWheel({
  turns,
  onTurn,
  disabled,
}: {
  turns: number;
  onTurn: () => void;
  disabled: boolean;
}) {
  const wheel = useRef<THREE.Group>(null);
  const targetRotation = useRef(0);

  useFrame((_, delta) => {
    if (!wheel.current) return;

    targetRotation.current = turns * (Math.PI * 2) / 3;

    wheel.current.rotation.z = THREE.MathUtils.damp(
      wheel.current.rotation.z,
      targetRotation.current,
      4,
      delta
    );
  });

  return (
    <group
      ref={wheel}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onTurn();
      }}
      onPointerOver={() => {
        if (!disabled) document.body.style.cursor = "grab";
      }}
      onPointerOut={() => {
        document.body.style.cursor = "default";
      }}
    >
      {/* Main wheel ring */}
      <mesh position={[0, 0, 0.38]}>
        <torusGeometry args={[0.78, 0.075, 20, 96]} />
        <meshStandardMaterial
          color="#c0c5c2"
          metalness={1}
          roughness={0.19}
        />
      </mesh>

      {/* Inner wheel */}
      <mesh position={[0, 0, 0.36]}>
        <torusGeometry args={[0.58, 0.035, 16, 96]} />
        <meshStandardMaterial
          color="#707976"
          metalness={0.98}
          roughness={0.25}
        />
      </mesh>

      {/* Four spokes */}
      {[0, 1, 2, 3].map((i) => (
        <group key={i} rotation={[0, 0, i * Math.PI / 2]}>
          <mesh position={[0, 0.43, 0.38]} castShadow>
            <boxGeometry args={[0.105, 0.82, 0.13]} />
            <meshStandardMaterial
              color="#c4cbc6"
              metalness={1}
              roughness={0.2}
            />
          </mesh>

          {/* Handle */}
          <mesh position={[0, 0.9, 0.38]} castShadow>
            <cylinderGeometry args={[0.075, 0.075, 0.28, 24]} />
            <meshStandardMaterial
              color="#777f7b"
              metalness={1}
              roughness={0.2}
            />
          </mesh>
        </group>
      ))}

      {/* Center hub */}
      <mesh position={[0, 0, 0.48]}>
        <cylinderGeometry args={[0.3, 0.3, 0.18, 48]} />
        <meshStandardMaterial
          color="#aab2ad"
          metalness={1}
          roughness={0.18}
        />
      </mesh>

      {/* Center cap */}
      <mesh position={[0, 0, 0.59]}>
        <cylinderGeometry args={[0.19, 0.19, 0.07, 48]} />
        <meshStandardMaterial
          color="#d1d5d2"
          metalness={1}
          roughness={0.15}
        />
      </mesh>
    </group>
  );
}

function VaultDoor({
  turns,
  unlocked,
  onTurn,
}: {
  turns: number;
  unlocked: boolean;
  onTurn: () => void;
}) {
  const door = useRef<THREE.Group>(null);

  useFrame((_, delta) => {
    if (!door.current) return;

    door.current.rotation.y = THREE.MathUtils.damp(
      door.current.rotation.y,
      unlocked ? -1.75 : 0,
      1.05,
      delta
    );
  });

  return (
    <group position={[-2.15, 0, 0]}>
      {/* Door pivot */}
      <group ref={door}>
        <group position={[2.15, 0, 0]}>
          {/* Massive main door */}
          <mesh
            rotation={[Math.PI / 2, 0, 0]}
            castShadow
            receiveShadow
          >
            <cylinderGeometry args={[2.25, 2.25, 0.48, 128]} />
            <meshStandardMaterial
              color="#858c89"
              metalness={0.97}
              roughness={0.29}
            />
          </mesh>

          {/* Front steel plate */}
          <mesh position={[0, 0, 0.245]}>
            <circleGeometry args={[2.17, 128]} />
            <meshStandardMaterial
              color="#a0a6a2"
              metalness={0.97}
              roughness={0.31}
            />
          </mesh>

          {/* Outer rim */}
          <mesh position={[0, 0, 0.27]}>
            <torusGeometry args={[2.17, 0.065, 20, 128]} />
            <meshStandardMaterial
              color="#d0d4d1"
              metalness={1}
              roughness={0.18}
            />
          </mesh>

          {/* Inner mechanical ring */}
          <mesh position={[0, 0, 0.29]}>
            <torusGeometry args={[1.48, 0.035, 16, 128]} />
            <meshStandardMaterial
              color="#686f6b"
              metalness={0.98}
              roughness={0.22}
            />
          </mesh>

          {/* Outer bolts */}
          {Array.from({ length: 32 }).map((_, i) => {
            const angle = (i / 32) * Math.PI * 2;

            return (
              <mesh
                key={i}
                position={[
                  Math.cos(angle) * 1.99,
                  Math.sin(angle) * 1.99,
                  0.32,
                ]}
              >
                <cylinderGeometry args={[0.043, 0.043, 0.035, 20]} />
                <meshStandardMaterial
                  color="#515956"
                  metalness={1}
                  roughness={0.22}
                />
              </mesh>
            );
          })}

          {/* Locking bolts */}
          <LockingBolt
            position={[0, 1.68, 0.35]}
            rotation={Math.PI / 2}
            unlocked={unlocked}
          />

          <LockingBolt
            position={[0, -1.68, 0.35]}
            rotation={-Math.PI / 2}
            unlocked={unlocked}
          />

          <LockingBolt
            position={[1.68, 0, 0.35]}
            rotation={0}
            unlocked={unlocked}
          />

          <LockingBolt
            position={[-1.68, 0, 0.35]}
            rotation={Math.PI}
            unlocked={unlocked}
          />

          <CentralWheel
            turns={turns}
            onTurn={onTurn}
            disabled={unlocked}
          />
        </group>
      </group>
    </group>
  );
}

function VaultScene({
  turns,
  unlocked,
  onTurn,
}: {
  turns: number;
  unlocked: boolean;
  onTurn: () => void;
}) {
  const cameraTarget = useRef(new THREE.Vector3(0, 0, 9));

  useFrame(({ camera }, delta) => {
    const target = unlocked
      ? new THREE.Vector3(-0.5, 0, 4.2)
      : new THREE.Vector3(0, 0, 9);

    cameraTarget.current.lerp(target, 1 - Math.exp(-delta * 0.7));
    camera.position.copy(cameraTarget.current);
    camera.lookAt(0, 0, 0);
  });

  return (
    <>
      <ambientLight intensity={0.8} />

      <directionalLight
        position={[4, 7, 8]}
        intensity={3}
        castShadow
      />

      <spotLight
        position={[-4, 2, 5]}
        intensity={45}
        angle={0.75}
        penumbra={1}
        color="#ffffff"
      />

      <pointLight
        position={[0, 0, -1]}
        intensity={unlocked ? 35 : 2}
        color="#c9d2cd"
      />

      <VaultDoor
        turns={turns}
        unlocked={unlocked}
        onTurn={onTurn}
      />

      {/* Dark vault interior */}
      <mesh position={[0, 0, -2.8]}>
        <planeGeometry args={[30, 30]} />
        <meshStandardMaterial
          color="#242b28"
          metalness={0.8}
          roughness={0.65}
        />
      </mesh>

      <Environment preset="warehouse" />
    </>
  );
}

export default function Start() {
  const [turns, setTurns] = useState(0);
  const [unlocked, setUnlocked] = useState(false);
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    if (!unlocked) return;

    const timer = window.setTimeout(() => {
      setEntered(true);
    }, 3500);

    return () => window.clearTimeout(timer);
  }, [unlocked]);

  const handleTurn = () => {
    if (unlocked) return;

    setTurns((previous) => {
      const next = previous + 1;

      if (next === 3) {
        window.setTimeout(() => {
          setUnlocked(true);
        }, 1000);
      }

      return next;
    });
  };

  return (
    <main className="vault-screen">
      <AnimatePresence mode="wait">
        {!entered ? (
          <motion.div
            key="vault"
            className="vault-experience"
            initial={{ opacity: 1 }}
            exit={{
              opacity: 0,
              scale: 1.12,
              filter: "blur(18px)",
              transition: { duration: 1.8, ease: "easeInOut" },
            }}
          >
            <Canvas
              shadows
              camera={{ position: [0, 0, 9], fov: 42 }}
              dpr={[1, 2]}
              gl={{ antialias: true }}
            >
              <Suspense fallback={null}>
                <VaultScene
                  turns={turns}
                  unlocked={unlocked}
                  onTurn={handleTurn}
                />
              </Suspense>
            </Canvas>
          </motion.div>
        ) : (
          <motion.div
            key="inside"
            className="vault-interior"
            initial={{
              opacity: 0,
              scale: 0.9,
              filter: "blur(16px)",
            }}
            animate={{
              opacity: 1,
              scale: 1,
              filter: "blur(0px)",
            }}
            transition={{
              duration: 1.8,
              ease: "easeOut",
            }}
          >
            <Suspense fallback={null}>
              <Layer1 />
            </Suspense>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Permanent Android App Download QR */}
      <motion.a
        href="https://github.com/Kushagra-369/ZeroKey/releases/latest/download/ZeroKey.apk"
        target="_blank"
        rel="noopener noreferrer"
        className="zerokey-download-qr"
        initial={{ opacity: 0, y: -12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.6 }}
        aria-label="Download ZeroKey Android app"
      >
        <div className="qr-heading">
          <span className="qr-status-dot" />
          ANDROID APP
        </div>

        <div className="qr-image-container">
          <QRCodeSVG
            value="https://github.com/Kushagra-369/ZeroKey/releases/latest/download/ZeroKey.apk"
            size={116}
            level="H"
            bgColor="#ffffff"
            fgColor="#101713"
            includeMargin
          />
        </div>

        <div className="qr-download-label">
          SCAN TO DOWNLOAD
        </div>

        <div className="qr-version-label">
          ZERO KEY · v1.0.0
        </div>
      </motion.a>
    </main>
  );
}
