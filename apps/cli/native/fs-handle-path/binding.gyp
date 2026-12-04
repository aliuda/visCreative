{
  "targets": [
    {
      "target_name": "fs_handle_path",
      "sources": ["fs_handle_path.c"],
      "defines": ["NAPI_VERSION=8", "UNICODE", "_UNICODE"],
      "msvs_settings": { "VCCLCompilerTool": { "ExceptionHandling": 0, "WarningLevel": 4 } },
      "xcode_settings": { "MACOSX_DEPLOYMENT_TARGET": "11.0" }
    }
  ]
}
