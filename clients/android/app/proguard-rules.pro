-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt

-keep,includedescriptorclasses class cn.crosery.cc.**$$serializer { *; }
-keepclassmembers class cn.crosery.cc.** {
    *** Companion;
}
-keepclasseswithmembers class cn.crosery.cc.** {
    kotlinx.serialization.KSerializer serializer(...);
}
