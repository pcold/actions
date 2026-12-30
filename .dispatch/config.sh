LINEAR_TEAM="SCA"
GH_REPO="pcold/actions"
PROMPT_FILE="$DISPATCH_HOME/prompt.md"
GATES='"$DISPATCH_ENGINE/build-lock.sh" bash -c "set -e; cd claude-review && npm install --legacy-peer-deps --no-package-lock --no-save --ignore-scripts typescript@6.0.3 @types/node@26.6.6 yaml@2.9.1 && node --test && node --test ../gradle-ci/*.test.ts && npx tsc --noEmit --strict --module nodenext --skipLibCheck --types node --allowImportingTsExtensions src/*.ts ../gradle-ci/*.ts"'
LOCAL_REVIEW=".github/workflows/self-review.yml"

BRANCH_PREFIX="disp"
MAX_JOBS=3
MODEL="opus"
SLOT_DIR="$HOME/.dispatch-slots"
MACHINE_MAX_JOBS=6
