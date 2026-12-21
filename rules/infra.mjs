// Infrastructure rules, split by what they read.
import containers from './infra-containers.mjs';
import clusterAndCi from './infra-cluster-ci.mjs';

export default [...containers, ...clusterAndCi];
