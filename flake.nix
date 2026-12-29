{
  description = "Paseo plugins and the OpenCode permission classifier";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      lib = nixpkgs.lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
        "x86_64-darwin"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      packageJson = lib.importJSON ./package.json;
      vendor = (lib.importJSON ./plugins/pad/vendor.json).genui;

      # The Paseo release the plugin SDK and the daemon patches are checked
      # against. Bump it together with @getpaseo/plugin in package.json.
      paseo = {
        version = "0.22.4";
        appImage = {
          url = "https://github.com/getpaseo/paseo/releases/download/v0.22.4/Paseo-x86_64.AppImage";
          hash = "sha256-Y375H2M6APKGdVVbBoP8ht4nlh7lQU3+vSvfnmdA5j8=";
        };
      };
    in
    assert lib.assertMsg (packageJson.devDependencies."@getpaseo/plugin" == paseo.version) ''
      package.json pins @getpaseo/plugin ${
        packageJson.devDependencies."@getpaseo/plugin"
      }, but flake.nix checks against Paseo ${paseo.version}.
      Bump both together, then regenerate pnpm-lock.yaml and the pnpmDeps hash.
    '';
    {
      # Plugin directories for Nix-managed installations.
      packages = forAllSystems (
        pkgs:
        lib.genAttrs (builtins.attrNames (builtins.readDir ./plugins)) (
          name:
          pkgs.runCommand "paseo-plugin-${name}" { } ''
            cp -r ${./plugins + "/${name}"} $out
          ''
        )
        // {
          opencode-permission-classifier = pkgs.runCommand "opencode-permission-classifier" { } ''
            cp -r ${./opencode-plugins/permission-classifier} $out
          '';
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShellNoCC {
          packages = [
            pkgs.nodejs
            pkgs.pnpm_12
            pkgs.prek
            pkgs.nixfmt
            pkgs.markdownlint-cli2
            pkgs.gitleaks
          ];
        };
      });

      checks = forAllSystems (
        pkgs:
        let
          # Bumped deliberately: a new pnpm major can change the store
          # layout, and with it the dependency hash below.
          pnpm = pkgs.pnpm_12;
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./package.json
              ./pnpm-lock.yaml
              ./pnpm-workspace.yaml
              ./tsconfig.base.json
              ./plugins
              ./opencode-plugins
              ./scripts
              ./daemon-patches
            ];
          };
          # The repository's dev dependencies, shared by every check that runs a
          # script. Only the manifest and lockfile, so editing a plugin does not refetch.
          pnpmDeps = pkgs.fetchPnpmDeps {
            pname = "paseo-plugins";
            inherit pnpm;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./package.json
                ./pnpm-lock.yaml
                ./pnpm-workspace.yaml
              ];
            };
            fetcherVersion = 5;
            hash = "sha256-VSbEwl6IIu8Tt2mLuHus84k7Dg/yp6W1R4aYYVRY11I=";
          };
          nodeCheck =
            name: script:
            pkgs.stdenvNoCC.mkDerivation {
              pname = "paseo-plugins-${name}";
              version = paseo.version;
              inherit src pnpmDeps;
              nativeBuildInputs = [
                pkgs.nodejs
                pnpm
                pkgs.pnpmConfigHook
              ];
              buildPhase = ''
                runHook preBuild
                ${script}
                runHook postBuild
              '';
              installPhase = "touch $out";
            };
          paseoApp = pkgs.appimageTools.extract {
            pname = "paseo";
            inherit (paseo) version;
            src = pkgs.fetchurl paseo.appImage;
          };
          genui = builtins.fetchGit {
            url = vendor.repository;
            inherit (vendor) rev;
            shallow = true;
          };
        in
        {
          typecheck = nodeCheck "typecheck" "node scripts/typecheck.mjs";
          pad-tests = nodeCheck "pad-tests" "node --test scripts/test-pad.mjs";
          permission-router-tests =
            (nodeCheck "permission-router-tests" "pnpm run test:permission-router").overrideAttrs
              (old: {
                nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.gitMinimal ];
              });
          permission-classifier-tests =
            (nodeCheck "permission-classifier-tests" "pnpm run test:permission-classifier").overrideAttrs
              (old: {
                nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.gitMinimal ];
              });
          permission-l1-vendored = nodeCheck "permission-l1-vendored" "pnpm run check:permission-l1";

          # The pad's copy of genui is genui's own files, unedited, at the
          # commit vendor.json names: pad code goes in pad-* files instead.
          genui-vendored = pkgs.runCommand "paseo-plugins-genui-vendored" { } ''
            ${lib.concatMapStrings (file: ''
              cmp ${genui}/${file} ${./plugins/pad + "/${file}"}
            '') vendor.files}
            cmp ${genui}/LICENSE ${./plugins/pad/LICENSE.genui}
            touch $out
          '';
        }
        # The release's daemon code comes from the Linux AppImage; the
        # JavaScript is the same in every platform's build.
        // lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
          daemon-patches = nodeCheck "daemon-patches" "node scripts/test-daemon-patches.mjs ${paseoApp}/resources/app.asar";
        }
      );

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
