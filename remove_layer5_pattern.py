#!/usr/bin/env python3
from pathlib import Path
root=Path.cwd()
def patch(rel, pairs):
 p=root/rel
 s=p.read_text()
 for old,new,label in pairs:
  n=s.count(old)
  if n!=1: raise SystemExit(f'{rel}: expected one {label}, found {n}; stopped')
  s=s.replace(old,new,1)
 p.write_text(s)
 print('Patched',rel)

patch('Backend/src/models/layer5.model.ts',[
('  "normal_signature",\n  "custom_dynamic_pattern",\n] as const;','  "normal_signature",\n] as const;','component list'),
('      normal_signature: enrolled.has("normal_signature"),\n      custom_dynamic_pattern: enrolled.has("custom_dynamic_pattern"),','      normal_signature: enrolled.has("normal_signature"),','enrollment map'),
('      normal_signature: "pending",\n      custom_dynamic_pattern: "pending",','      normal_signature: "pending",','verification map')])
patch('Backend/src/controller/enrollment.controller.ts',[
('  "normal_signature",\n  "custom_dynamic_pattern",\n] as const;','  "normal_signature",\n] as const;','component list'),
('         WHERE user_id = $1 AND status = \'active\'`,\n        [userId]','         WHERE user_id = $1 AND status = \'active\'\n           AND component = ANY($2::varchar[])`,\n        [userId, [...LAYER5_COMPONENTS]]','enrollment count')])
patch('Backend/src/models/approval.model.ts',[
('            AND l.consumed_at IS NULL\n        ) = 5','            AND l.consumed_at IS NULL\n            AND l.component IN (\'left_palm\', \'right_palm\', \'both_eyes_iris\', \'normal_signature\')\n        ) = 4','first approval count'),
('              AND l.consumed_at IS NULL\n          ) = 5','              AND l.consumed_at IS NULL\n              AND l.component IN (\'left_palm\', \'right_palm\', \'both_eyes_iris\', \'normal_signature\')\n          ) = 4','second approval count')])
p=root/'Backend/src/controller/layer5.controller.ts'
s=p.read_text()
def once(old,new,label):
 global s
 if s.count(old)!=1: raise SystemExit(f'layer5.controller.ts: expected one {label}, found {s.count(old)}; stopped')
 s=s.replace(old,new,1)
once('import { createHash, randomBytes, timingSafeEqual } from "crypto";','import { randomBytes } from "crypto";','crypto imports')
once('  normal_signature: "experimental_behavioral_signature",\n  custom_dynamic_pattern: "experimental_behavioral_dynamic_pattern",','  normal_signature: "experimental_behavioral_signature",','modality')
once('  normal_signature: 0.74,\n  custom_dynamic_pattern: 0.70,','  normal_signature: 0.74,','threshold')
once('  normal_signature: [\n    "Draw your normal handwritten signature naturally inside the canvas.",\n  ],\n  custom_dynamic_pattern: [\n    "Draw your enrolled dynamic pattern at your natural speed and rhythm.",\n  ],','  normal_signature: [\n    "Draw your normal handwritten signature naturally inside the canvas.",\n  ],','prompt')
once('interface StoredPatternTemplate {\n  sequenceHashHex: string;\n  timingVector: number[];\n}\n\n','','pattern template')
once('      const { samples, stroke_count, sequence, timing_vector } = req.body ?? {};\n      let payloadToStore: StoredBiometricTemplate | StoredSignatureTemplate | StoredPatternTemplate;','      const { samples, stroke_count } = req.body ?? {};\n      let payloadToStore: StoredBiometricTemplate | StoredSignatureTemplate;','payload')
a=s.find('      if (componentParam === "custom_dynamic_pattern") {')
b=s.find('      } else if (componentParam === "normal_signature") {',a)
if a<0 or b<0: raise SystemExit('enrollment pattern branch not found')
s=s[:a]+'      if (componentParam === "normal_signature") {'+s[b+len('      } else if (componentParam === "normal_signature") {'):]
a=s.find('      if (componentParam === "custom_dynamic_pattern") {',s.find('static async verifyLogin'))
b=s.find('      } else if (componentParam === "normal_signature") {',a)
if a<0 or b<0: raise SystemExit('login pattern branch not found')
s=s[:a]+'      if (componentParam === "normal_signature") {'+s[b+len('      } else if (componentParam === "normal_signature") {'):]
p.write_text(s); print('Patched',p)
p=root/'Frontend/src/components/Layer5/Layer5.tsx'; s=p.read_text()
def oncef(old,new,label):
 global s
 if s.count(old)!=1: raise SystemExit(f'Layer5.tsx: expected one {label}, found {s.count(old)}; stopped')
 s=s.replace(old,new,1)
oncef('  extractPalmRegionDescriptor,\n  extractPatternFeatures,\n  extractSignatureFeatures,\n  type PatternEvent,\n  type SignaturePoint,','  extractPalmRegionDescriptor,\n  extractSignatureFeatures,\n  type SignaturePoint,','imports')
oncef('  | "normal_signature"\n  | "custom_dynamic_pattern";','  | "normal_signature";','type')
oncef('kind: "camera" | "signature" | "pattern"','kind: "camera" | "signature"','kind')
oncef('  { id: "normal_signature", label: "4. Handwritten Signature", kind: "signature" },\n  { id: "custom_dynamic_pattern", label: "5. Custom 4x4 Dynamic Pattern", kind: "pattern" },','  { id: "normal_signature", label: "4. Handwritten Signature", kind: "signature" },','tab')
oncef('    normal_signature: Boolean(initialEnrolled?.normal_signature),\n    custom_dynamic_pattern: Boolean(initialEnrolled?.custom_dynamic_pattern),','    normal_signature: Boolean(initialEnrolled?.normal_signature),','completed state')
oncef('  const [patternEvents, setPatternEvents] = useState<PatternEvent[]>([]);\n\n','','pattern state')
oncef('    setSigSamples([]);\n    setPatternEvents([]);\n    setError("");','    setSigSamples([]);\n    setError("");','pattern reset')
a=s.find('  function handlePatternCell(cell: number) {'); b=s.find('  async function submitEnrollment() {',a)
if a<0 or b<0: raise SystemExit('pattern handler not found')
s=s[:a]+s[b:]
oncef('      } else {\n        const feat = extractPatternFeatures(patternEvents);\n        body = { sequence: feat.sequence, timing_vector: feat.timingVector };\n      }\n','      }\n','enrollment pattern payload')
a=s.find('  async function submitPatternLogin() {'); b=s.find('  const doneCount =',a)
if a<0 or b<0: raise SystemExit('pattern login function not found')
s=s[:a]+s[b:]
a=s.find('        {activeMeta.kind === "pattern" && ('); b=s.find('        {status &&',a)
if a<0 or b<0: raise SystemExit('pattern UI not found')
s=s[:a]+s[b:]
p.write_text(s); print('Patched',p)
print('Done. Layer 5 pattern removed; DB migration constraints retained for legacy rows.')
