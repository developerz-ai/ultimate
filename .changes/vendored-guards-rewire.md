### Fixed

- The `vendored-guards` codemod moves every import of a renamed guard copy to its new name, `import('./<name>')` included, not only the import in that guard's own test. A guard that imports a copy the run deleted (the unedited shipped form) is reported, not left importing a file that is gone.
