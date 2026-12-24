/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */
import { Runners, ReportAggregator, util as oxutil, cliutil } from 'oxygen-cli';
import path from 'path';
import moment from 'moment';
import detectPort from 'detect-port';
import ServiceBase from './ServiceBase';
import cp from 'child_process';
import { TEST_TARGET_TO_DRIVER_KEY } from './SeleniumService';
const FAILED = 'failed'; // was: import { FAILED } from 'oxygen-cli/build/model/status'

// Events
const EVENT_LOG_ENTRY = 'LOG_ENTRY';
const EVENT_BREAKPOINT = 'BREAKPOINT';
const EVENT_BREAKPOIN_DEACTIVATE = 'BREAKPOIN_DEACTIVATE';
const EVENT_BREAKPOIN_RESOLVED = 'BREAKPOIN_RESOLVED';
const EVENT_LINE_UPDATE = 'LINE_UPDATE';
const EVENT_TEST_STARTED = 'TEST_STARTED';
const EVENT_TEST_ENDED = 'TEST_ENDED';
const EVENT_SEND_START_DATA = 'SEND_START_DATA';
const REPL_START = 'REPL_START';
const REPL_RESULT = 'REPL_RESULT';
const REPL_CAN_START = 'REPL_CAN_START';

// Severities
const SEVERITY_ERROR = 'ERROR';
const SEVERITY_INFO = 'INFO';
const SEVERITY_PASSED = 'PASSED';

// how long a graceful stop waits for runner.dispose() (which asks the worker process to close
// its WebDriver session, release cloud-grid slots, etc. via IPC) before giving up and moving on
// to a force-kill anyway. dispose() can hang indefinitely — e.g. the worker process can't process
// that IPC message while its JS event loop is halted at a debugger breakpoint pause — so a plain
// "Stop" must not wait on it forever.
const GRACEFUL_STOP_TIMEOUT_MS = 2500;

export default class TestRunnerService extends ServiceBase {
    constructor() {
        super();
        this.isRunning = false;
        this.isStopping = false;
        this.runner = null;
        this.reporter = null;
        this.mainFilePath = null;
        this.currentTransactionName = null;
        this.currentDriverKey = null; // driver started for the in-progress web test, if any
        this.lastTestFailed = false;
        // bumped on every start() call; lets a run's finally block detect a newer run has
        // already begun and avoid clobbering its driver state (see runGeneration check below).
        this._runGeneration = 0;
    }

    async start(mainFilePath, breakpoints, runtimeSettings, runSettings) {
        let processingError;
        if (this.runner) {
            throw Error('Previous test is still running. Stop the previous test before calling "start" method.');
        }
        this.isRunning = true;
        this.isStopping = false;
        this.currentDriverKey = null;
        this.lastTestFailed = false;
        const runGeneration = ++this._runGeneration;
        const framework = runtimeSettings.framework || 'oxygen';
        // store mainFilePath for later, so when we receive LINE_UPDATE event from Oxygen, 
        // we can bubble it up and include the file name in addition to line number (Oxygen sends only a line number)
        this.mainFilePath = mainFilePath;
        const filename = path.basename(this.mainFilePath, '.js');
        const testConfig = {
            testName: filename,
            framework: framework,
            dbgPort: await detectPort(10205),
            ...runtimeSettings,
        };

        const {
            paramFilePath, 
            paramMode,
            useAllParameters,
            iterations,
            reopenSession,
            env,
            dbgPort,
            testMode,
            testTarget,
            testProvider,
            seleniumBrowserTimeout,
            seleniumTimeout,
            seleniumPid,
            stepDelay,
            testName,
            rootPath,
            oxConfigFile,
            edgePath,
            firefoxPath
        } = testConfig;
        let testsuite = null;

        let saveParamMode;
        try {
            saveParamMode = paramMode;

            if (useAllParameters) {
                saveParamMode = 'all';
            }

            testsuite = await oxutil.generateTestSuiteFromJSFile(mainFilePath, paramFilePath, saveParamMode, true);
        } catch (e) {
            // could get exception only if param file loading fails
            this._emitLogEvent(SEVERITY_ERROR, `Test failed: Unable to load parameters file: ${e.message}`);
            this._emitTestEnded(null, e);
            this.isRunning = false; // oxygen crashed - nothing to dispose, so just unset local vars
            this.runner = null;
            return;
        }
        
        if (!useAllParameters) {
            // set iterations count
            testsuite.cases[0].iterationCount = iterations;
        }
        const casesBreakpoints = this._convertBreakpointsToOxygenFormat(breakpoints);
        testsuite.cases[0].breakpoints = casesBreakpoints;
        // prepare launch options and capabilities
        let options = {};
        let caps = {};
        options.suites = [testsuite];
        options.debugPortIde = dbgPort;
        options.require = {
            allow: true,
            allowGlobal: true
        };
        options.reopenSession = reopenSession || false;
        options.disableScreenshot = true;
        const cloudProviderSvc = this.getService('CloudProvidersService');
        let provider = null;

        if (cloudProviderSvc && testProvider && testProvider.id) {
            provider = cloudProviderSvc.getProvider(testProvider.id);

            if (provider) {
                const providerCaps = provider.updateCapabilities(testTarget, caps, testName);

                for (var value in providerCaps) {
                    caps[value] = providerCaps[value];
                }

                const providerOptions = provider.updateOptions(testTarget, options);
                options = Object.assign(options, providerOptions);
            }
        }
        const integrationProvidersSvc = this.getService('IntegrationProvidersService');
        if (integrationProvidersSvc) {
            const applitoolsProvider = integrationProvidersSvc.getProvider('applitools');
            if (applitoolsProvider) {
                const applitoolsProviderOptions = applitoolsProvider.updateOptions(options);
                options = Object.assign(options, applitoolsProviderOptions);
            }
        }

        if (runSettings && typeof runSettings === 'object') {
            options = Object.assign(options, runSettings);
        }
        // add local run options, if no cloud provider was selected
        if (!testProvider || !testProvider.id) {
            // prepare module parameters
            if (testMode === 'resp') {
                options.mode = 'web';
                caps.browserName = 'chrome';
                caps['goog:chromeOptions'] = {
                    mobileEmulation: {
                        deviceName: testTarget
                    }
                };
                // responsive mode always drives Chrome via mobile emulation —
                // start (or reuse) the local chromedriver, same as regular web mode
                if (!options.seleniumUrl) {
                    const seleniumService = this.getService('SeleniumService');
                    let driverPort = null;
                    try {
                        driverPort = seleniumService && await seleniumService.startDriver('chrome');
                    } catch (e) {
                        console.warn('Failed to start chrome driver', e);
                    }
                    if (!driverPort) {
                        const e = new Error(
                            'Unable to start the local WebDriver for Chrome. ' +
                            'The matching driver may not be installed — check the WebDriver log.'
                        );
                        this._emitLogEvent(SEVERITY_ERROR, `Test failed: ${e.message}`);
                        this._emitTestEnded(null, e);
                        this.isRunning = false; // nothing was launched yet, so just unset local vars
                        this.runner = null;
                        this.mainFilePath = null;
                        return;
                    }
                    this.currentDriverKey = 'chrome';
                    options.seleniumUrl = `http://localhost:${driverPort}`;
                }
            } else if (testMode === 'mob') {
                options.mode = 'mob';
                let deviceName = null;
                let platformName = 'Android';
                let platformVersion = null;
                // in mobile mode, testTarget shall be an object that includes device information (id, osName and osVersion)
                if (testTarget && typeof testTarget === 'object') {
                    deviceName = testTarget.name || testTarget.id;
                    platformName = testTarget.osName;
                    platformVersion = testTarget.osVersion;
                }
                else if (testTarget && typeof testTarget === 'string') {
                    deviceName = testTarget;
                }
                caps.deviceName = deviceName;
                caps.platformName = platformName;
                caps.platformVersion = platformVersion;
            } else if (testMode === 'web') {
                options.mode = 'web';
                if (!options.seleniumUrl) {
                    // TEST_TARGET_TO_DRIVER_KEY only maps testTarget values whose driver key
                    // differs from the testTarget itself (e.g. MicrosoftEdgeIEMode -> ie) - for
                    // everything else (chrome, firefox, and plain 'ie' for classic Internet
                    // Explorer) the testTarget value already IS the driver key. Defaulting to
                    // 'chrome' here instead of testTarget meant selecting plain "Internet
                    // Explorer" (testTarget 'ie', absent from the map since its key equals its
                    // value) silently started chromedriver instead of IEDriverServer - the
                    // capabilities sent afterwards still correctly said browserName: 'ie', so
                    // chromedriver rejected the session with "No matching capabilities found"
                    // rather than anything pointing at the real cause. Match the same fallback
                    // SeleniumService.checkDriver() already uses correctly.
                    const driverKey = TEST_TARGET_TO_DRIVER_KEY[testTarget] || testTarget;
                    // Get rid of leftover IE windows and IE driver processes from a previous run. This has to
                    // happen BEFORE the driver is started below: doing it afterwards (as it used to be done, right
                    // before the test is launched) also kills the IEDriverServer that has just been started for
                    // this very run, and the test then fails with "Unable to connect to http://localhost:9518/".
                    if (driverKey === 'ie') {
                        this._killIEWebdriver();
                    }
                    const seleniumService = this.getService('SeleniumService');
                    let driverPort = null;
                    try {
                        driverPort = seleniumService && await seleniumService.startDriver(driverKey);
                    } catch (e) {
                        console.warn(`Failed to start ${driverKey} driver`, e);
                    }
                    if (!driverPort) {
                        const e = new Error(
                            `Unable to start the local WebDriver for "${testTarget}". ` +
                            'The matching driver may not be installed — check the WebDriver log.'
                        );
                        this._emitLogEvent(SEVERITY_ERROR, `Test failed: ${e.message}`);
                        this._emitTestEnded(null, e);
                        this.isRunning = false; // nothing was launched yet, so just unset local vars
                        this.runner = null;
                        this.mainFilePath = null;
                        return;
                    }
                    // this test run "owns" this driver process — stop it once the
                    // test finishes (see the finally block in start())
                    this.currentDriverKey = driverKey;
                    // native drivers serve WebDriver protocol at their root path —
                    // no /wd/hub (that suffix was specific to the Selenium hub)
                    options.seleniumUrl = `http://localhost:${driverPort}`;
                }
                options.browserName = testTarget;
                // @FIXME: this option should be exposed in reports settings
                options.screenshots = 'never';
                caps.browserName = testTarget;
                if (testTarget === 'MicrosoftEdgeIEMode') {
                    caps.browserName = 'ie';
                    caps['se:ieOptions'] = {
                        'ie.edgechromium': true,
                        'ie.edgepath': edgePath
                    };
                } else if (testTarget === 'firefox' && firefoxPath) {
                    // geckodriver only looks for Firefox on the OS PATH / default
                    // install location, and fails session creation if it's
                    // installed somewhere else — point it at the detected binary
                    caps['moz:firefoxOptions'] = {
                        binary: firefoxPath
                    };
                }
            }
        }
            
        if (stepDelay) {
            options.delay = stepDelay;
        }

        if (rootPath) {
            options.rootPath = rootPath;
        }

        if (seleniumPid) {
            options.seleniumPid = seleniumPid;
        }

        if (seleniumBrowserTimeout) {
            options.seleniumBrowserTimeout = seleniumBrowserTimeout;
        }

        if (seleniumTimeout) {
            options.seleniumTimeout = seleniumTimeout;
        }
        // make sure to load and merge IDE defined test options with the project configuration file
        if (oxConfigFile) {
            const targetFile = cliutil.processTargetPath(oxConfigFile);            
            // console.log('TestRunner : targetFile', targetFile);

            if (targetFile) {
                const argv = {};
                // set environment name, if value was selected by user in the Settings dialog
                if (env) {
                    argv.env = env;
                }
                let config;
                try {
                    config = await cliutil.getConfigurations(targetFile, argv, this.mainFilePath);
                    this._updateCapsWithEnvironmentVariables(caps, env, config.envs);
                } catch (e) {
                    this.notify({
                        type: EVENT_LOG_ENTRY,
                        severity: SEVERITY_ERROR,
                        message: e.message,
                    });
                }

                if (config && config.suites) {
                    if (oxConfigFile && mainFilePath && mainFilePath === oxConfigFile) {
                        // delete synthetic suites generated for script file mode
                        delete options.suites;
                    } else {
                        delete config.suites;
                    }
                }

                if (config && config.specs) {
                    if (oxConfigFile && mainFilePath && mainFilePath === oxConfigFile) {
                        // ignore
                    } else {
                        // override specs from config file to run single feature file
                        config.specs = [mainFilePath];
                    }
                }

                let oxConfigOptions;
                
                try {
                    oxConfigOptions = await cliutil.generateTestOptions(config, argv); 
                } catch (e) {
                    processingError = e;
                }

                if (oxConfigOptions) {
                    if (oxConfigOptions.suites && Array.isArray(oxConfigOptions.suites) && oxConfigOptions.suites.length > 0) {
                        oxConfigOptions.suites.map((suite, suiteIdx) => {
                            if (suite && suite.cases && Array.isArray(suite.cases) && suite.cases.length > 0) {
                                suite.cases.map((caze, cazeIdx) => {
                                    if (caze && caze.path) {
                                        if (breakpoints && Object.keys(breakpoints)) {
                                            const casesBreakpoints = this._convertBreakpointsToOxygenFormat(breakpoints);
                                            oxConfigOptions.suites[suiteIdx]['cases'][cazeIdx]['breakpoints'] = casesBreakpoints;
                                        }
                                    }
                                });
                            }
                        });
                    }

                    // merge IDE and project options (IDE options override project options)
                    options = { ...oxConfigOptions, ...options};

                    // load paramManager fron paramFilePath if exist
                    if (
                        paramFilePath &&
                        options.suites &&
                        Array.isArray(options.suites) &&
                        options.suites.length > 0
                    ) {
                        options.suites.map(async (suite, suiteIdx) => {
                            options.suites[suiteIdx]['paramManager'] = await oxutil.loadParameterManager(null, paramFilePath, saveParamMode);
                        });
                    }
                }
            }
        }
        

        if (caps) {
            const playStartEventData = {
                provider: 'Local'
            };

            if (caps.browserName) {
                playStartEventData.browserName = caps.browserName;
            }
            if (caps.browserVersion) {
                playStartEventData.browserVersion = caps.browserVersion;
            }
            if (caps.platform) {
                playStartEventData.platform = caps.platform;
            }
            if (caps['lambda:options']) {
                playStartEventData.provider = 'Lambdatest';
            }
            if (caps['testingBot:options']) {
                playStartEventData.provider = 'TestingBot';
            }
            if (caps['sauce:options']) {
                playStartEventData.provider = 'Saucelabs';
            }
            if (caps['perfectoMobile:options']) {
                playStartEventData.provider = 'PerfectoMobile';
            }
            
            this._emitplayStartEvent(playStartEventData);
        }

        // initialize Oxygen Runner
        try {
            if (!processingError) {
                options._oxide = true;
                this.reporter = new ReportAggregator(options);
                provider && await provider.onBeforeTest(caps, options, this.reporter);
                await this._launchTest(options, caps);
                provider && await provider.onAfterTest();
            } else {
                this._emitTestEnded(null, processingError);
            }
        } catch (e) {
            provider && await provider.onAfterTest(e);
            // the error at .init stage can be caused by parallel call to .kill() method
            // make sure in case we are in the middle of stopping the test to ignore any error at this stage
            if (!this.isStopping) {
                this._emitTestEnded(null, e);
            }            
        }      
        finally {
            this.isRunning = false;
            // skip if a newer run has already started and claimed currentDriverKey for itself
            // (stop() can null this.runner before this finally block gets to run)
            if (this.currentDriverKey && runGeneration === this._runGeneration) {
                // driver is only stopped when the test did not fail, so a failed
                // browser session stays open for inspection/debugging, matching
                // the existing chrome/edge cleanup behavior in oxygen-cli.
                // A manual Stop (isStopping) keeps the browser open too: relying on lastTestFailed alone
                // was racy, as it is only set when a FAILED result event happens to arrive before this
                // block runs (a CANCELED result sets it to false), so the browser closed only sometimes.
                const seleniumService = this.getService('SeleniumService');
                if (seleniumService && !this.lastTestFailed && !this.isStopping) {
                    await seleniumService.stopDriver(this.currentDriverKey);
                }
                this.currentDriverKey = null;
            }
            // dispose Oxygen Runner and mark the state as not running, before updating the UI
            await this.dispose();
        }
    }

    async stop(force = false) {
        // Deliberately does NOT stop the Selenium driver — a manual Stop is treated like a failed
        // test (see lastTestFailed in start()'s finally), leaving the browser open for inspection.
        // The next start() reuses it (health-checked) or respawns if it's no longer alive.
        if (!force) {
            this.notify({
                type: EVENT_LOG_ENTRY,
                severity: SEVERITY_INFO,
                message: moment().format('YYYY-MM-DD HH:mm:ss') + ' Test finished with status --> CANCELED'
            });
        }
        if (this.reporter && this.reporter.removeListener) {
            this.reporter.removeListener('runner:start',() => {});
            this.reporter.removeListener('runner:end',() => {});
            this.reporter.removeListener('step:start',() => {});
            this.reporter.removeListener('step:end',() => {});
            this.reporter.removeListener('test-error',() => {});
            this.reporter.removeListener('log',() => {});
        }

        if (this.runner) {
            this.isStopping = true;
            this.isRunning = false;
            try {
                if (this.runner.removeListener) {
                    this.runner.removeListener('breakpoint',() => {});
                    this.runner.removeListener('init-done',() => {});
                    this.runner.removeListener('line-update',() => {});
                    this.runner.removeListener('log',() => {});
                    this.runner.removeListener('test-error',() => {});
                    this.runner.removeListener('iteration-end',() => {});
                    this.runner.removeListener('test-end',() => {});
                    this.runner.removeListener('repl',() => {});
                }

                if (!force) {
                    await this._disposeWithTimeout(this.runner, 'CANCELED');
                }
                await this.runner.kill('CANCELED');

                this.runner = null;
                this.mainFilePath = null;
            }
            catch (e) {
                console.error('Dispose failed', e);
                // ignore any errors
            }
        }
        return 'stoped';
    }

    // races runner.dispose() against a timeout so a hung dispose() (e.g. the worker can't
    // process the IPC message while paused at a breakpoint) can't block stop() forever — a normal,
    // fast dispose still returns immediately, only a stuck one is capped. Either way stop()
    // proceeds to kill() right after this returns. The dispose() call itself is left running in
    // the background rather than aborted if it's the timeout that wins the race, in case it
    // completes on its own and closes the WebDriver session/cloud-grid slot cleanly before the
    // kill actually lands; its result is irrelevant by that point, so any eventual rejection
    // (e.g. once the process gets killed out from under it) is swallowed to avoid an unhandled
    // rejection.
    async _disposeWithTimeout(runner, status) {
        const disposePromise = runner.dispose(status).catch(() => {});
        let timeoutHandle;
        const timeoutPromise = new Promise((resolve) => {
            timeoutHandle = setTimeout(resolve, GRACEFUL_STOP_TIMEOUT_MS);
        });
        await Promise.race([disposePromise, timeoutPromise]);
        clearTimeout(timeoutHandle);
    }

    async updateBreakpoints(breakpoints, filePath) {
        if (this.runner && breakpoints && filePath) {
            return await this.runner.updateBreakpoints(breakpoints, filePath);
        } else {
            return null;
        }
    }

    continue() {
        if (this.runner) {
            this.runner.debugContinue();
        }
    }

    async dispose(status = null) {
        if (this.runner) {
            this.runner.dispose(status).then(()=>{});
            this.runner = null;
            this.mainFilePath = null;
            this.isRunning = false;
        }
    }

    _killIEWebdriver() {
        if (process.platform !== 'win32') {
            return false;
        }

        let allSucceeded = true;
        for (const imageName of ['iexplore.exe', 'IEDriverServer_x86.exe', 'IEDriverServer.exe']) {
            try {
                cp.execSync(`taskkill /F /IM ${imageName}`);
            }
            catch (e) {
                // taskkill exits non-zero when no matching process is running, which is the
                // routine case - this runs before every IE test, whether or not a stray
                // process actually exists - so only surface anything genuinely unexpected.
                const notFound = e.status === 128 || (e.stderr && e.stderr.toString().includes('not found'));
                if (!notFound) {
                    console.error(`Unable to kill ${imageName}:`, e);
                    allSucceeded = false;
                }
            }
        }
        return allSucceeded;
    }

    async _launchTest(opts, caps) {
        const runner = this.runner = this._instantiateRunner(opts);
        if (!runner) {
            const framework = opts.framework;
            throw new Error(`Cannot find runner for the specified framework: ${framework}.`);
        }
        this._hookToOxygenEvents();
        try {
            this._emitLogEvent(SEVERITY_INFO, moment().format('YYYY-MM-DD HH:mm:ss') + ' Initializing...');
            // initialize runner
            await runner.init(opts, caps, this.reporter);   
            // run test 
            this._emitLogEvent(SEVERITY_INFO, moment().format('YYYY-MM-DD HH:mm:ss') + ' Running test...');
            const result = await runner.run();
            // dispose runner

            if (result && result.status) {
                await runner.dispose(result.status);
            }
        }
        catch (e) {
            // if this is custom error message
            if (e.error) {
                var errMsg = '';
                var err = e.error;
                if (err.type)
                    errMsg += err.type + ' - ';
                if (err.message)
                    errMsg += err.message;
                else
                    errMsg = err.toString();
                throw new Error(errMsg);
            }
            else {
                throw e;
            }
        }
        finally {
            this.runner = null;
        }
    }

    _instantiateRunner(opts) {
        const framework = opts.framework || 'oxygen';
        if (Runners.hasOwnProperty(framework)) {
            return new Runners[framework](opts);
        }
        return null;
    }

    _emitTestStarted() {
        this.finished = false;
        this.notify({
            type: EVENT_TEST_STARTED,
        });
    }

    _emitplayStartEvent(playStartEventData) {
        this.notify({
            type: EVENT_SEND_START_DATA,
            data: playStartEventData
        });
    }

    _emitTestEnded(result, error, noLog = false) {
        this.finished = true;
        const status = result && result.status ? result.status.toUpperCase() : 'FAILED';
        this.lastTestFailed = status === 'FAILED';
        if (!noLog) {
            let duration = result && result.duration/1000;

            if (duration) {
                if (duration > 60) {
                    const m = parseInt(duration/60);
                    const s = duration-m*60;
                    duration = `${m.toFixed(0)}m ${s.toFixed(0)}s`;
                } else {
                    duration = duration.toFixed(0)+'s';
                }
            }


            let severity = SEVERITY_PASSED;

            if (error) {
                severity = SEVERITY_ERROR;
                if (typeof error === 'string') {
                    this.notify({
                        type: EVENT_LOG_ENTRY,
                        severity: SEVERITY_ERROR,
                        message: `Test failed: ${error}.`
                    });
                }
                else {
                    let message;

                    // avoid print error message twice
                    if (
                        error &&
                        error.stack &&
                        error.message &&
                        error.stack.includes(error.message)
                    ) {
                        message = `Test failed: ${error.stack}`;
                    } else {
                        message = `Test failed: ${error.message}. ${error.stack || ''}`;
                    }

                    this.notify({
                        type: EVENT_LOG_ENTRY,
                        severity: SEVERITY_ERROR,
                        message: message,
                    });
                }
            }
            else if (result && result.failure) {
                severity = SEVERITY_ERROR;
                const loc = this._getLocationInfo(result.failure.location);
                const message = result.failure.message ? ` "${result.failure.message}"` : '';
                let locStr = loc && loc.line && loc.file  ? ` at ${loc.file} line ${loc.line}` : '';
                
                if (result.failure.cucumberLocation) {
                    const cucumberParts = result.failure.cucumberLocation.split(':');
                    const cucumberFile = cucumberParts[0];
                    const cucumberLine = cucumberParts[1];

                    if (cucumberFile && cucumberLine) {
                        locStr += `
Cucumber file ${cucumberFile} line ${cucumberLine}`;
                    }
                }
                this.notify({
                    type: EVENT_LOG_ENTRY,
                    severity: SEVERITY_ERROR,
                    message: `Test failed: [${result.failure.type}]${message}${locStr}`
                });

                if (result.failure.type && result.failure.type === 'CHROMEDRIVER_ERROR') {
                    this.notify({
                        type: 'ON_CHROME_DRIVER_ERROR_AFTER_TEST_ENDED'
                    });
                }
            }

            let durationPart = '';

            if (duration) {
                durationPart = ` in ${duration}`;
            }
            this._emitLogEvent(severity, `${moment().format('YYYY-MM-DD HH:mm:ss')} Test finished${durationPart} with status --> ${status}.`);
        }

        this.notify({
            type: EVENT_TEST_ENDED,
            result: this._toIpcSafe(result),
        });
    }

    // result.context.vars carries whatever the user's test script stored via `vars.foo = ...`
    // (see OxygenWorker.js) completely unsanitized - a webdriverio element handle, a driver
    // reference, or any other non-plain value there makes the whole result object fail
    // Electron's structured-clone serialization when sent over IPC, silently dropping this
    // TEST_ENDED event and leaving the UI stuck (see WebContents.send's "Failed to serialize
    // arguments" error). Round-tripping through JSON strips anything IPC can't carry anyway
    // (functions, undefined, driver-object internals) while keeping the plain report data
    // intact; the circular-reference guard covers values a driver/element proxy is likely to
    // contain that plain JSON.stringify would otherwise throw on.
    _toIpcSafe(value) {
        if (value === null || typeof value !== 'object') {
            return value;
        }
        const seen = new WeakSet();
        try {
            return JSON.parse(JSON.stringify(value, (key, val) => {
                if (typeof val === 'object' && val !== null) {
                    if (seen.has(val)) {
                        return '[Circular]';
                    }
                    seen.add(val);
                }
                return val;
            }));
        } catch (e) {
            console.warn('Failed to sanitize test result for IPC, sending null instead:', e);
            return null;
        }
    }

    _emitLogEvent(severity, message) {
        if (this.runner && this.isRunning) {
            this.notify({
                type: EVENT_LOG_ENTRY,
                severity: severity,
                message: message,
            });
        }
    }

    _emitLineUpdate(time, file, line, primary) {
        if (this.runner && this.isRunning) {
            // console.log('--- debug _emitLineUpdate ---');
            // console.log('line', line);
            // console.log('file', file);
            // console.log('--- debug ---');
    
            this.notify({
                type: EVENT_LINE_UPDATE,
                time,
                file,
                line,
                primary,
            });
        }
    }

    _hookToOxygenEvents() {        
        this.reporter.on('runner:start', ({ rid, opts, caps }) => {
            this._emitTestStarted();
        });

        this.reporter.on('runner:end', ({ rid, result }) => {
            if (this.currentTransactionName) {
                this._emitLogEvent(SEVERITY_PASSED, `<-- Transaction "${this.currentTransactionName}" PASSED`);
                this.currentTransactionName = null;
            }
            this._emitTestEnded(result);
        });

        this.reporter.on('step:start', ({ rid, step }) => {
            const loc = this._getLocationInfo(step.location);
            if (loc) {
                // determine if this the primary file or not (so we can open the relevant tab)
                const primary = this.mainFilePath === loc.file;
                this._emitLineUpdate(step.time, loc.file, loc.line, primary);
            }
            if (step.name && step.name === 'transaction' && step.args && step.args.length) {
                const transactionName = step.args[0];
                // if new transaction has started, then report success on the previous one
                if (this.currentTransactionName && this.currentTransactionName !== transactionName) {
                    this._emitLogEvent(SEVERITY_PASSED, `<-- Transaction "${this.currentTransactionName}" PASSED`);
                }
                this.currentTransactionName = transactionName;
                this._emitLogEvent(SEVERITY_INFO, `--> Transaction "${transactionName}" STARTED`);
            }
        });

        this.reporter.on('step:end', ({ rid, step }) => {
            const transactionName = step ? step.transaction : undefined;
            if (this.currentTransactionName && this.currentTransactionName === transactionName) {
                if (step.status === FAILED) {
                    this.currentTransactionName = null;
                    this._emitLogEvent(SEVERITY_ERROR, `<-- Transaction "${transactionName}" FAILED`);
                }
            }
        });

        // @params breakpoint
        if (this.runner && this.runner.on) {
            this.runner.on('breakpoint', (breakpoint) => {
                this._handleBreakpoint(breakpoint);
            });

            this.runner.on('breakpointError', (breakpointError) => {
                this._handleBreakpointError(breakpointError);
            });
            
            this.runner.on('test-error', (err) => {
                let message = '';
                if (err.type && err.message) {
                    message = `${err.type} - ${err.message}`;
                } else if (err.type) {
                    message += ` ${err.type}`;
                } else if (err.message) {
                    message += ` ${err.message}`;
                }
                if (err.line) {
                    message += ` at line ${err.line}`;
                }

                if (err.location) {
                    const loc = this._getLocationInfo(err.location);
                    let locStr = loc && loc.line && loc.file  ? ` at ${loc.file} line ${loc.line}` : '';
                    if (err.cucumberLocation) {
                        const cucumberParts = err.cucumberLocation.split(':');
                        const cucumberFile = cucumberParts[0];
                        const cucumberLine = cucumberParts[1];

                        if (cucumberFile && cucumberLine) {
                            locStr += `
Cucumber file ${cucumberFile} line ${cucumberLine}`;
                        }
                    }

                    message += locStr;
                }

                this._emitLogEvent(SEVERITY_ERROR, message);
            });

            this.runner.on('repl', (msg) => {
                this._handleRepl(msg);
            });
        }


        this.reporter.on('log', ({ level, msg, src }) => {    
            if (src && src !== 'system') {
                this._emitLogEvent(level ? level.toUpperCase() : SEVERITY_INFO, msg);
            }
        });
    }

    _handleBreakpointError(breakpointError) {
        if (!breakpointError) {
            return;
        }
        const {
            message,
            lineNumber,
            fileName
        } = breakpointError;

        const editorFile = fileName ? fileName : this.mainFilePath;
        let editorLine = lineNumber;
        const time = moment.utc().valueOf();

        this.notify({
            type: EVENT_BREAKPOIN_DEACTIVATE,
            time,
            file: editorFile,
            line: editorLine,
            // alway open the tab (make it active) in which breakpoint occured
            primary: true,
        });

        if (message) {
            this._emitLogEvent(SEVERITY_INFO, message);
        }
    }

    _handleBreakpoint(breakpoint) {
        // the debugger can emit 'breakpoint' with a null payload (e.g. when it fails to
        // capture call frames for the paused context), but execution is genuinely paused
        // either way — if we don't notify the GUI, isPaused never becomes true and the
        // Continue button never appears, leaving the test stuck forever. Fall back to
        // safe defaults so the user can still resume, even without line/file to highlight.
        const { lineNumber, fileName, variables, resolved } = breakpoint || {};
        // if no fileName is received from the debugger (not suppose to happen), assume we are in the main script file
        const editorFile = fileName ? fileName : this.mainFilePath;
        // if we are in the main script file, adjust line number according to script boilerplate offset
        // if we are in the secondary file (loaded via `require`) add 1 since BP indices are 0-based.
        const editorLine = typeof lineNumber === 'number' ? lineNumber + 1 : null;

        const time = moment.utc().valueOf();

        // make sure to mark breakpoint line with current line mark (only if we know the line)
        if (editorLine !== null) {
            this.notify({
                type: EVENT_LINE_UPDATE,
                time,
                file: editorFile,
                line: editorLine,
                // alway open the tab (make it active) in which breakpoint occured
                primary: true,
            });
        }

        // notify GUI that we hit a breakpoint
        this.notify({
            type: EVENT_BREAKPOINT,
            time,
            file: editorFile,
            line: editorLine,
            variables: variables || []
        });

        if (resolved) {
            this.notify({
                type: EVENT_BREAKPOIN_RESOLVED,
                time,
                file: editorFile,
                line: editorLine,
                // alway open the tab (make it active) in which breakpoint occured
                primary: true,
            });
        }
    }

    _handleRepl(msg) {
        const {
            name,
            params,
            value
        } = msg;

        if (name === 'repl_started') {
            this.notify({
                type: REPL_START,
                message: name+' '+JSON.stringify(params)
            });
        }

        if (name === 'repl_result') {
            const {
                result,

                error,
                message
            } = params;

            if (error) {
                this.notify({
                    type: REPL_RESULT,
                    message: message
                });
            } else {
                this.notify({
                    type: REPL_RESULT,
                    message: JSON.stringify(result)
                });
            }
        }

        if (name === 'repl_canStart') {
            this.notify({
                type: REPL_CAN_START,
                value: value
            });
        }
    }

    async replClose() {
        if (this.runner) {
            return await this.runner.replClose();
        }
    }

    async replSend(cmd) {
        if (this.runner) {
            return await this.runner.replSend(cmd);
        }
    }

    async replStart() {
        if (this.runner) {
            return await this.runner.replStart();
        } else {
            console.log('this.runner not exist');
        }
    }

    _updateCapsWithEnvironmentVariables(caps, envName, allEnvVars) {
        if (!allEnvVars[envName]) {
            return;
        }
        const envVars = allEnvVars[envName];
        if (envVars['appium:app']) {
            caps['appium:app'] = envVars['appium:app'];
        }
    }

    _getLocationInfo(location) {
        if (!location) {
            return null;
        }
        if (location.startsWith('evalmachine.')) {
            // repl mode
            return;
        }

        const parts = location.split(':');

        let fileName;
        let line;
        let column;

        if (process.platform === 'win32') {
            if (parts.length === 4) {

                fileName = parts[0] + ':' + parts[1];
                // on Windows, file path might include Linux '/' path delimeter
                // make sure to replace it with a proper Windows path delimiter ('\')
                fileName = fileName.replace(/\//g, '\\');
                line = parts[2];
                column = parts[3];
                
            } else {
                // network folder
                fileName = parts[0];
                // on Windows, file path might include Linux '/' path delimeter
                // make sure to replace it with a proper Windows path delimiter ('\')
                fileName = fileName.replace(/\//g, '\\');
                line = parts[1];
                column = parts[2];

            }
        } else {
            if (parts.length != 3) {
                return null;
            }

            fileName = parts[0];
            line = parts[1];
            column = parts[2];
        }

        if (fileName.endsWith('OxygenWorker.js')) {
            // repl mode
            return;
        }

        return {
            file: fileName,
            line: parseInt(line),
            column: parseInt(column)
        };
    }
    /**
     * Converts IDE used breakpoint structure to Oxygen breakpoint structure
     * Source structure: property-based list of files and per each file an array of lines with active breakpoint.
     * Target structure: an array of objects with the following structure: { file: string, line: number }.
     * @param {Object} breakpoints 
     */
    _convertBreakpointsToOxygenFormat(breakpoints) {
        if (!breakpoints || typeof breakpoints !== 'object') {
            return null;
        }
        let _breakpoints = [];
        for (var filePath of Object.keys(breakpoints)) {
            if (!Array.isArray(breakpoints[filePath])) {
                continue;
            }
            for (var line of breakpoints[filePath]) {
                _breakpoints.push({ file: filePath, line: line });
            }
        }
        return _breakpoints;
    }
}
