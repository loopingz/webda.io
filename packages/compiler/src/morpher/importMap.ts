/** Module of the test classes */
export const TEST_CLASSES = "@webda/core/lib/test/index.js";

/**
 * Files of the Webda 3 packages renamed to `*.service.js` or `*.model.js`, with the names the index of their package
 * exports. `Name=default` is the default export of the file, that the index exports as `Name`.
 */
export const RENAMED_FILES: Record<string, string> = {
  "@webda/amqp/lib/pubsub": "AMQPPubSubService=default,AMQPPubSubParameters,AMQPPubSubService",
  "@webda/amqp/lib/queue": "AMQPQueue=default,AMQPQueue,AMQPQueueParameters",
  "@webda/async/lib/services/asyncjobservice":
    "AsyncJobService=default,AsyncJobService,AsyncJobServiceParameters,JobInfo",
  "@webda/async/lib/services/localrunner": "LocalRunner=default,LocalRunner,LocalRunnerParameters,ProcessAction",
  "@webda/async/lib/services/runner": "AgentInfo,NodeAgentInfo,Runner,RunnerParameters",
  "@webda/async/lib/services/servicerunner":
    "ServiceRunner=default,ActionMemoryLogger,ServiceAction,ServiceRunner,ServiceRunnerParameters",
  "@webda/aws/lib/deployers/cloudformation":
    "CloudFormationDeployer=default,CloudFormationDeployer,LAMBDA_LATEST_VERSION",
  "@webda/aws/lib/deployers/lambdapackager": "LambdaPackager=default,LambdaPackager",
  "@webda/aws/lib/services/cloudwatchlogger": "CloudWatchLogger=default,CloudWatchLogger,CloudWatchLoggerParameters",
  "@webda/aws/lib/services/dynamodb": "DynamoStore=default,DynamoStore,DynamoStoreParameters",
  "@webda/aws/lib/services/lambdacaller": "LambdaAsyncJobEvent,LambdaCaller,LambdaCommandEvent",
  "@webda/aws/lib/services/lambdaserver": "LambdaServer=default,AWSEventsHandler,LambdaServer",
  "@webda/aws/lib/services/route53": "Route53Service",
  "@webda/aws/lib/services/s3binary": "S3Binary=default,S3Binary,S3BinaryParameters",
  "@webda/aws/lib/services/secretsmanager": "AWSSecretsManager=default,AWSSecretsManager,AWSSecretsManagerParameters",
  "@webda/aws/lib/services/sqsqueue": "SQSQueue=default,SQSQueue,SQSQueueParameters",
  "@webda/core/lib/models/ident": "Ident,IdentTokens",
  "@webda/core/lib/models/ownermodel": "OwnerModel",
  "@webda/core/lib/models/rolemodel": "RoleModel",
  "@webda/core/lib/models/user": "SimpleUser,User",
  "@webda/core/lib/queues/memoryqueue": "MemoryQueue,MemoryQueueParameters",
  "@webda/core/lib/services/binary":
    "Binaries,BinariesImpl,BinariesItem,Binary,BinaryEvents,BinaryFile,BinaryFileInfo,BinaryFiles,BinaryMap,BinaryMetadata,BinaryNotFoundError,BinaryParameters,BinaryService,EventBinary,EventBinaryMetadataUpdate,EventBinaryUploadSuccess,LocalBinaryFile,MemoryBinaryFile",
  "@webda/core/lib/services/cron": "Cron,CronDefinition,CronService",
  "@webda/core/lib/services/cryptoservice":
    "CryptoService=default,CryptoService,CryptoServiceParameters,JWTOptions,KeysRegistry,SecretString,StringEncrypter",
  "@webda/core/lib/services/domainservice": "DomainService,DomainServiceParameters",
  "@webda/core/lib/services/notificationservice":
    "MultiNotificationService=default,MultiNotificationParameters,MultiNotificationService,NotificationService",
  "@webda/core/lib/services/prometheus": "PrometheusParameters,PrometheusService",
  "@webda/core/lib/services/resource": "ResourceService=default,ResourceService,ResourceServiceParameters",
  "@webda/core/lib/stores/memory": "MemoryStore,StorageMap",
  "@webda/gcp/lib/services/firestore":
    "FireStore=default,FireStore,FireStoreIndex,FireStoreIndexOrder,FireStoreParameters",
  "@webda/gcp/lib/services/pubsub": "GCPPubSubService=default,GCPPubSubParameters,GCPPubSubService",
  "@webda/gcp/lib/services/queue": "GCPQueue=default,GCPQueue,GCPQueueParameters",
  "@webda/gcp/lib/services/storage":
    "Storage=default,DownloadParams,PutObjectParams,SignedUrlParams,Storage,StorageObject,StorageObjectMeta,StorageParameters",
  "@webda/google-auth/lib/google-auth":
    "GoogleAuthentication=default,EventGoogleOAuthToken,GoogleAuthentication,GoogleParameters",
  "@webda/graphql/lib/graphql": "GraphQLContextExtension,GraphQLParameters,GraphQLService",
  "@webda/hawk/lib/apikey": "ApiKey=default,ApiKey",
  "@webda/hawk/lib/hawk": "HawkService=default,HawkContext,HawkCredentials,HawkService,HawkServiceParameters",
  "@webda/kubernetes/lib/services/kuberunner": "KubeRunner=default,KubeRunner,KubeRunnerParameters",
  "@webda/mongo/lib/mongodb": "MongoStore=default,MongoParameters,MongoStore",
  "@webda/otel/lib/otel": "OtelLogger,OtelService,OtelServiceParameters",
  "@webda/postgres/lib/postgresstore": "PostgresStore=default,PostgresParameters,PostgresStore",
  "@webda/runtime/lib/models/binarymodel": "BinaryModel",
  "@webda/runtime/lib/services/cluster": "ClusterMessage,ClusterService,ClusterServiceParameters",
  "@webda/runtime/lib/services/echo": "EchoService,EchoServiceParameters",
  "@webda/runtime/lib/services/proxy": "ProxyParameters,ProxyService,createHttpHeader",
  "@webda/runtime/lib/services/version": "VersionService,VersionServiceParameters",
  "@webda/runtime/lib/utils/password": "PasswordEncryptionService"
};

/**
 * Move the imports of the renamed files to the index of their package
 * @param files - the names of each file
 * @returns the replacements, for {@link replacePackages}
 */
function toIndex(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).flatMap(([specifier, names]) =>
      names.split(",").map(entry => {
        const [name, source = name] = entry.split("=");
        return [`${specifier}:${source}`, `${specifier.split("/lib/")[0]}:${name}`];
      })
    )
  );
}

/**
 * Imports to move, by module specifier, with the exported names after a `:`
 *
 * A deep specifier (`@webda/x/lib/...`) also matches with its `.js` extension. The packages have no `exports`, so a deep
 * target has its extension.
 */
export const replacePackages: Record<string, string> = {
  ...toIndex(RENAMED_FILES),
  // Move to @webda/fs
  "@webda/core:FileStore,FileBinary,FileQueue,FileQueueParameters": "@webda/fs",
  // Move to @webda/utils
  "@webda/core:DeepPartial,NotEnumerable,FilterAttributes,Throttler,NDJSONStream,NDJSonReader,BufferWritableStream,GunzipConditional,StorageFinder,YAMLUtils,TransformCase,TransformCaseType,getCommonJS,JSONUtils,FileUtils,WaitFor,WaitLinearDelay,WaitDelayer,sleep,WaitExponentialDelay,WaitDelayerFactory,WaitDelayerDefinition,WaitDelayerFactories,CancelablePromise,CancelableLoopPromise":
    "@webda/utils",
  // Move to @webda/models
  "@webda/core:ModelRef,ModelRefWithCreate,UuidModel,ModelRelated,ModelLinker,ModelLink,ModelLinksSimpleArray,ModelLinksArray,ModelParent":
    "@webda/models",
  // Move to @webda/test
  "@testdeck/mocha": "@webda/test",
  // Rename WebdaQL to WebdaQL in its own module
  "@webda/core:WebdaQL": "@webda/ql:*WebdaQL",
  // Rename CoreModelDefinition to ModelClass
  "@webda/core:CoreModelDefinition": "@webda/core:ModelClass",
  // The test classes have their own directory
  "@webda/core/lib/test:TestApplication": TEST_CLASSES,
  "@webda/core/lib/test:WebdaTest": `${TEST_CLASSES}:WebdaApplicationTest`,
  "@webda/core/lib/test:WebdaSimpleTest": `${TEST_CLASSES}:WebdaInternalSimpleTest`
};
