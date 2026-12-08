// Rewrites the engine jar with the classes in <classes dir> in place of its own: java Repack.java <in.jar> <classes dir> <out.jar>
// A stream copy, because Suwayomi's fat jar has duplicate entries (LICENSE, ...): `jar uf` refuses to update it and
// Python's zipfile refuses to read it. The first copy of a duplicate is kept, which is the one the JVM loads.
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.zip.*;

public class Repack {
    public static void main(String[] a) throws Exception {
        Path out = Paths.get(a[1]);
        Map<String, byte[]> classes = new LinkedHashMap<>();
        try (var s = Files.walk(out)) {
            for (Path p : (Iterable<Path>) s::iterator) {
                if (Files.isRegularFile(p)) classes.put(out.relativize(p).toString().replace(File.separatorChar, '/'), Files.readAllBytes(p));
            }
        }
        Set<String> seen = new HashSet<>();
        int replaced = 0;
        try (ZipInputStream in = new ZipInputStream(new BufferedInputStream(new FileInputStream(a[0])));
             ZipOutputStream zo = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(a[2])))) {
            for (ZipEntry e; (e = in.getNextEntry()) != null; ) {
                String n = e.getName();
                if (!seen.add(n)) continue;
                if (classes.containsKey(n)) { replaced++; continue; }
                ZipEntry o = new ZipEntry(n);
                o.setTime(e.getTime());
                zo.putNextEntry(o);
                in.transferTo(zo);
                zo.closeEntry();
            }
            for (var c : classes.entrySet()) {
                zo.putNextEntry(new ZipEntry(c.getKey()));
                zo.write(c.getValue());
                zo.closeEntry();
            }
        }
        // 10 classes of NewTransformer and Dex2jar (with their inner classes) are replaced; MissingCtorFixer's are new.
        if (replaced < 2) throw new IllegalStateException("replaced " + replaced + " classes: the engine jar no longer holds the dex2jar classes this patches");
        System.out.println("entries=" + seen.size() + " replaced=" + replaced + " added=" + (classes.size() - replaced));
    }
}
