package com.googlecode.d2j.dex;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;

/**
 * Uchiyomi patch. R8 drops trivial constructors and has callers run the super constructor directly
 * (new-instance X; invoke-direct Object.<init>), which Dalvik accepts and the JVM verifier rejects.
 * After conversion, every class that is constructed through a constructor it does not declare gets
 * one that only forwards to its superclass, which is exactly what R8 removed.
 */
public final class MissingCtorFixer {
    private MissingCtorFixer() {
    }

    public static void fix(Path root) throws IOException {
        List<Path> files;
        try (Stream<Path> s = Files.walk(root)) {
            files = s.filter(p -> p.toString().endsWith(".class")).collect(Collectors.toList());
        }
        Map<String, Path> pathOf = new HashMap<>();
        Map<String, String> superOf = new HashMap<>();
        Map<String, Set<String>> ctors = new HashMap<>();
        Set<String> calls = new LinkedHashSet<>();
        for (Path f : files) {
            ClassReader cr = new ClassReader(Files.readAllBytes(f));
            String name = cr.getClassName();
            Set<String> own = new HashSet<>();
            pathOf.put(name, f);
            superOf.put(name, cr.getSuperName());
            ctors.put(name, own);
            cr.accept(new ClassVisitor(Opcodes.ASM9) {
                @Override
                public MethodVisitor visitMethod(int access, String n, String d, String sig, String[] ex) {
                    if ("<init>".equals(n)) {
                        own.add(d);
                    }
                    return new MethodVisitor(Opcodes.ASM9) {
                        @Override
                        public void visitMethodInsn(int op, String owner, String mn, String md, boolean itf) {
                            if (op == Opcodes.INVOKESPECIAL && "<init>".equals(mn)) {
                                calls.add(owner + ' ' + md);
                            }
                        }
                    };
                }
            }, ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
        }
        Map<String, List<String>> add = new LinkedHashMap<>();
        Deque<String> todo = new ArrayDeque<>(calls);
        while (!todo.isEmpty()) {
            String c = todo.poll();
            int sp = c.indexOf(' ');
            String cls = c.substring(0, sp);
            String desc = c.substring(sp + 1);
            if (!ctors.containsKey(cls) || !ctors.get(cls).add(desc)) {
                continue;
            }
            add.computeIfAbsent(cls, k -> new ArrayList<>()).add(desc);
            String target = target(cls, desc, superOf.get(cls));
            if (target != null) {
                todo.add(target);
            }
        }
        for (Map.Entry<String, List<String>> e : add.entrySet()) {
            Path f = pathOf.get(e.getKey());
            String sup = superOf.get(e.getKey());
            ClassReader cr = new ClassReader(Files.readAllBytes(f));
            ClassWriter cw = new ClassWriter(cr, ClassWriter.COMPUTE_MAXS);
            cr.accept(new ClassVisitor(Opcodes.ASM9, cw) {
                @Override
                public void visitEnd() {
                    for (String d : e.getValue()) {
                        MethodVisitor mv = cv.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_SYNTHETIC, "<init>", d, null, null);
                        mv.visitCode();
                        mv.visitVarInsn(Opcodes.ALOAD, 0);
                        String target = target(e.getKey(), d, sup);
                        String callDesc = target == null ? baseDesc(d) : d;
                        int slot = 1;
                        for (Type t : Type.getArgumentTypes(callDesc)) {
                            if (target != null && isMarker(d) && slot > argSlots(baseDesc(d))) {
                                mv.visitInsn(Opcodes.ACONST_NULL);
                                continue;
                            }
                            mv.visitVarInsn(t.getOpcode(Opcodes.ILOAD), slot);
                            slot += t.getSize();
                        }
                        mv.visitMethodInsn(Opcodes.INVOKESPECIAL, sup, "<init>", callDesc, false);
                        mv.visitInsn(Opcodes.RETURN);
                        mv.visitMaxs(0, 0);
                        mv.visitEnd();
                    }
                    super.visitEnd();
                }
            }, 0);
            Files.write(f, cw.toByteArray());
        }
    }

    private static final String VOID = "Ljava/lang/Void;";

    /** {@code (d..., LY;, Ljava/lang/Void;)V} written by NewTransformer.fixSuperCtorOnNew. */
    static boolean isMarker(String desc) {
        Type[] a = Type.getArgumentTypes(desc);
        return a.length >= 2 && VOID.equals(a[a.length - 1].getDescriptor()) && a[a.length - 2].getSort() == Type.OBJECT;
    }

    static String baseDesc(String desc) {
        if (!isMarker(desc)) {
            return desc;
        }
        Type[] a = Type.getArgumentTypes(desc);
        return Type.getMethodDescriptor(Type.VOID_TYPE, java.util.Arrays.copyOf(a, a.length - 2));
    }

    static int argSlots(String desc) {
        return (Type.getArgumentsAndReturnSizes(desc) >> 2) - 1;
    }

    /**
     * The constructor call (owner + ' ' + desc) a generated X.<init>(desc) makes, or null when it calls the plain
     * superclass constructor baseDesc(desc) (the superclass is Y itself, outside this jar, or desc has no marker).
     */
    static String target(String cls, String desc, String sup) {
        if (!isMarker(desc) || sup == null) {
            return isMarker(desc) || sup == null ? null : sup + ' ' + desc;
        }
        Type[] a = Type.getArgumentTypes(desc);
        String y = a[a.length - 2].getInternalName();
        return y.equals(sup) ? null : sup + ' ' + desc;
    }
}
