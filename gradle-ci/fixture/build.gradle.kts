plugins {
    java
}

val testShard = providers.gradleProperty("testShard").orElse("none")

tasks.check {
    inputs.property("testShard", testShard)
    doLast { logger.lifecycle("Test shard: ${inputs.properties["testShard"]}") }
}
