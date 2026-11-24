/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */
import * as monaco from 'monaco-editor/esm/vs/editor/editor.main';
import { ICodeEditorService } from 'monaco-editor/esm/vs/editor/browser/services/codeEditorService';
import { PasteAction } from 'monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard';
import { TokenizationRegistry } from 'monaco-editor/esm/vs/editor/common/languages';
import React from 'react';
import { clipboard } from 'electron';
import path from 'path';
import { loadWASM } from 'onigasm';
import { Registry } from 'monaco-textmate';
import { wireTmGrammars } from 'monaco-editor-textmate';
import deepDiff from 'deep-diff';
import oxygenIntellisense from './intellisense';
import * as helpers from './helpers';
import onDidChangeModelContent from './onDidChangeModelContent';
import onDidChangeCursorSelection from './onDidChangeCursorSelection';

// monaco-editor's paste command checks base/common/platform#isWeb, which is
// explicitly false for Electron renderers — so its clipboard-service fallback that
// reads clipboard text is skipped entirely and paste (both Ctrl+V and the context
// menu, which invoke the same command) becomes a no-op. Register our own
// implementation with higher priority that reads via Electron's clipboard module.
if (PasteAction) {
    PasteAction.addImplementation(20000, 'oxygen-electron-paste', (accessor) => {
        const focusedEditor = accessor.get(ICodeEditorService).getFocusedCodeEditor();
        if (focusedEditor && focusedEditor.hasModel() && focusedEditor.hasTextFocus()) {
            const text = clipboard.readText();
            if (text) {
                focusedEditor.trigger('keyboard', 'paste', { text });
            }
            return true;
        }
        // Focus can also be in a text field of an editor widget, e.g. the search box of the Find/Replace widget. Monaco
        // cancels the Ctrl+V key press for those too (and then runs this command), so without the following nothing
        // would be pasted there.
        const active = document.activeElement;
        if (
            active &&
            (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') &&
            !active.readOnly &&
            !active.disabled &&
            active.closest('.monaco-editor')
        ) {
            const text = clipboard.readText();
            if (text) {
                // insertText replaces the selection, keeps the field's undo history and fires the 'input' event the widget listens to
                if (!document.execCommand('insertText', false, text)) {
                    active.setRangeText(text, active.selectionStart, active.selectionEnd, 'end');
                    active.dispatchEvent(new Event('input', { bubbles: true }));
                }
            }
            return true;
        }
        return false;
    });
}

const RATIO = 1.58;
const DEFAULT_FONT_SIZE = 12;
const FONT_SIZE_MIN = 12;
const FONT_SIZE_MAX = 36;

function noop() {}

const EDITOR_CONTAINER_CLASS_NAME = 'monaco-editor-container';
const EDITOR_ACTION_FIND = 'actions.find';
const EDITOR_ACTION_REPLACE = 'editor.action.startFindReplaceAction'; 

const MONACO_DEFAULT_OPTIONS = {
    fontSize: '12pt',
    lineHeight: 19,
    fontFamily: 'Fira Code',
    fontLigatures: true,
    automaticLayout: true,
    minimap: {
        enabled: false,
    },
    theme: 'oxygen-theme',
    suggest: {
        showFiles: false
    },
    hover: {
        delay: 900
    },
    // disable highlighting all other occurrences of the word under the caret
    occurrencesHighlight: 'off',
    // this app doesn't register any CodeActionProviders, so the "lightbulb" quick-fix icon only
    // ever shows suggestions from the inherited JS/TS language service (e.g. "add missing
    // import") that aren't meaningful for standalone Oxygen test scripts — and repositioning it
    // is a known source of "Cannot read properties of undefined (reading 'setPosition')" crashes
    // inside Monaco's own contentWidgets/lightBulbWidget internals when the widget gets disposed
    // mid-update (e.g. from rapid breakpoint-decoration updates). Disabling it removes the crash
    // entirely rather than chasing the race inside Monaco's minified core.
    lightbulb: {
        enabled: 'off'
    }
};

type Props = {
    activeLine: number | null,
    breakpoints: Array,
    disabledBreakpoints: Array,
    resolvedBreakpoints: Array,
    visible: boolean,
    editorReadOnly: boolean,
    fontSize: number,
    width: string | number,
    height: string | number,
    value: string,
    defaultValue: string,
    language: string,
    theme: string,
    filePath: string,
    fileName: string,
    options: object,
    waitUpdateBreakpoints: boolean,
    featureLanguageLoaded: boolean,
    editorDidMount: Function,
    editorWillMount: Function,
    onValueChange: Function,
    onSelectionChange: Function,
    onBreakpointsUpdate: Function,
    setFatureLanguageLoaded: Function,
    handleMainMenuEvent: Function
};

export default class MonacoEditor extends React.Component<Props> {

    constructor(props) {
        super(props);
        this.editorContainer = undefined;
        this.__current_value = props.value;
        this.elem = null;

        this.state = {
            // editorClass holds an optional class name which will be added to editor's container DIV 
            editorClasses: [],
        };
    }

    componentDidMount() {
        try {
            this.initMonaco();
        } catch (e) {
            console.log('monaco editor e', e);
        }

        this.elem = document.getElementById('editors-container-wrap');
        if (this.elem && this.elem.addEventListener) {
            this.elem.addEventListener('addContentEvent', (event) => {            
                const {
                    filePath,
                    fileName,
                } = this.props;
    
                if (
                    filePath &&
                    event.detail && 
                    event.detail.filePath && 
                    (filePath === event.detail.filePath || filePath+fileName === event.detail.filePath) && 
                    this.editor && 
                    this.editor.getModel()
                ) {
                    
                    this.editor.getModel().applyEdits([{
                        range: monaco.Range.fromPositions(this.editor.getPosition()),
                        text: event.detail.generatedCode
                    }]);
                }
            });
        }
    }

    shouldComponentUpdate(nextProps, nextState) {    
        const propsStatus = this.determineUpdatedProps(nextProps);
        // return true if one or more properties has been updated
        const shouldUpdate = Object.keys(propsStatus).reduce( (sum, nextKey) => sum || propsStatus[nextKey], false);
        return shouldUpdate;
    }

    componentDidUpdate(prevProps) {
        let updateFontSize = false;
        let updateActiveLine = false;

        const propsDiff = deepDiff(prevProps, this.props);

        if (prevProps.fontSize !== this.props.fontSize && this.editor) {
            updateFontSize = this.props.fontSize;

            // update editor
            this.editor.updateOptions({ 
                fontSize: this.props.fontSize,
                lineHeight: this.props.fontSize*RATIO
            });
        }

        if (this.props.value !== this.__current_value && propsDiff) {
            // Always refer to the latest value
            this.__current_value = this.props.value;
            // Consider the situation of rendering 1+ times before the editor mounted
            if (this.editor) {
                this.__prevent_trigger_change_event = true;
                this.editor.setValue(this.__current_value);
                this.__prevent_trigger_change_event = false;
            }

            helpers.markParams(this.editor, this.__current_value);
            helpers.markTransactions(this.editor, this.__current_value);
        }
        if (prevProps.language !== this.props.language) {
            monaco.editor.setModelLanguage(this.editor.getModel(), this.props.language);
        }

        if (prevProps.editorReadOnly !== this.props.editorReadOnly && this.editor) {
            this.editor.updateOptions({ readOnly: this.props.editorReadOnly });
        }
        
        if (prevProps.waitUpdateBreakpoints !== this.props.waitUpdateBreakpoints && this.editor) {
            if (this.props.waitUpdateBreakpoints) {
                helpers.makeBreakpointsHalfOpacity(this.editor);
            } else {
                helpers.makeBreakpointsFullOpacity(this.editor);
            }
        }

        // breakpoints normally only ever grows here in response to the user's own gutter
        // clicks, which write straight to the editor's own decorations first and only reach
        // this prop afterwards (see onBreakpointsUpdate below) - so it was never wired up to
        // remove markers when it shrinks or is externally cleared (e.g. a "Clear All
        // Breakpoints" action). Reconcile the editor's own markers down to whatever lines are
        // still in props here, so that path works too - this only ever removes, it never adds,
        // so it can't race with or duplicate the gutter-click flow.
        if (this.editor && deepDiff(prevProps.breakpoints, this.props.breakpoints)) {
            const currentLines = Array.isArray(this.props.breakpoints) ? this.props.breakpoints : [];
            helpers.getBreakpointMarkers(this.editor).forEach((marker) => {
                if (!currentLines.includes(helpers.getMarkerLine(marker))) {
                    helpers.removeBreakpointMarker(this.editor, marker);
                }
            });
        }

        if (deepDiff(prevProps.disabledBreakpoints, this.props.disabledBreakpoints)) {
            helpers.makeBreakpointsHollowCircle(this.editor, this.props.disabledBreakpoints);
        }
        if (deepDiff(prevProps.resolvedBreakpoints, this.props.resolvedBreakpoints)) {
            if (
                this.props.resolvedBreakpoints &&
                Array.isArray(this.props.resolvedBreakpoints) &&
                this.props.resolvedBreakpoints.length > 0
            ) {
                this.props.resolvedBreakpoints.map((item) => {
                    helpers.addBreakpointMarker(this.editor, item, this.props.fontSize, this.props.disabledBreakpoints, this.props.resolvedBreakpoints);
                });
            } else {
                helpers.makeBreakpointsResolwedCircle(this.editor, this.props.resolvedBreakpoints);
            }
        }        
        
        if (prevProps.activeLine !== this.props.activeLine) {
            const { activeLine } = this.props;
            // scroll view into the current active line
            if (activeLine && Number.isInteger(activeLine)) {
                this.editor.revealLineInCenter(activeLine);
            }
            // set current line marker or clear it if activeLine is null
            updateActiveLine = activeLine;
        }
        if (prevProps.theme !== this.props.theme) {
            monaco.editor.setTheme(this.props.theme);
        }
        if (
            this.editor &&
            (this.props.width !== prevProps.width || this.props.height !== prevProps.height)
        ) {
            this.editorLayoutAndFocus();
        }
        else if (this.editor && this.props.visible === true && this.props.visible !== prevProps.visible) {
            this.editorLayoutAndFocus();
        }

        if (typeof updateActiveLine !== 'boolean' && updateFontSize) {
            //update ActiveLine and FontSize
            helpers.updateActiveLineMarker(this.editor, updateActiveLine, updateFontSize);
        } else if (typeof updateActiveLine !== 'boolean') {
            //update ActiveLine
            helpers.updateActiveLineMarker(this.editor, updateActiveLine, this.props.fontSize);
        } else if (updateFontSize) {
            //update FontSize
            const { activeLine } = this.props;
            helpers.updateActiveLineMarker(this.editor, activeLine, updateFontSize);
        }

        if (updateFontSize) {
            const editorBreakpoints = helpers.breakpointMarkersToLineNumbers(this.editor);

            if (editorBreakpoints && Array.isArray(editorBreakpoints)) {
                editorBreakpoints.map((item) => {
                    helpers.addBreakpointMarker(this.editor, item, updateFontSize, this.props.disabledBreakpoints, this.props.resolvedBreakpoints);
                });
            }


            if (this.props.resolvedBreakpoints && Array.isArray(this.props.resolvedBreakpoints)) {
                this.props.resolvedBreakpoints.map((item) => {
                    helpers.addBreakpointMarker(this.editor, item, updateFontSize, this.props.disabledBreakpoints, this.props.resolvedBreakpoints);
                });
            }
        }

        if (
            prevProps.value !== this.props.value &&
            this.props.breakpoints &&
            Array.isArray(this.props.breakpoints) &&
            this.props.breakpoints.length > 0
        ) {
            this.onBreakpointsUpdate(helpers.breakpointMarkersToLineNumbers(this.editor));
        }
    }

    componentWillUnmount() {
        this.destroyMonaco();

        if (this.elem) {
            this.elem.removeEventListener('addContentEvent', () => {});
        }
    }


    determineUpdatedProps(diffProps) {
        return {
            // prevent re-render when editor's value property is changed by onDidChangeModelContent event
            // otherwise, we will have an unneccessary call to editor.setValue (in componentDidUpdate)
            // and duplicated render
            value:
            this.editor ?
                diffProps.value !== this.props.value &&
            diffProps.value !== this.editor.getValue() : false,
            lang:
            diffProps.language !== this.props.language,
            activeLine:
            diffProps.activeLine !== this.props.activeLine,
            theme:
            diffProps.theme !== this.props.theme,
            size:
            this.props.width !== diffProps.width || this.props.height !== diffProps.height,
            visible:
            this.props.visible !== diffProps.visible,
            editorReadOnly:
            diffProps.editorReadOnly !== this.props.editorReadOnly,
            fontSize:
            diffProps.fontSize !== this.props.fontSize,
            waitUpdateBreakpoints:
            diffProps.waitUpdateBreakpoints !== this.props.waitUpdateBreakpoints,
            breakpoints: !!deepDiff(diffProps.breakpoints, this.props.breakpoints),
            disabledBreakpoints: !!deepDiff(diffProps.disabledBreakpoints, this.props.disabledBreakpoints),
            resolvedBreakpoints: !!deepDiff(diffProps.resolvedBreakpoints, this.props.resolvedBreakpoints)
        };
    }

    editorWillMount() {
        const { editorWillMount } = this.props;
        editorWillMount(monaco);
    }

    editorLayoutAndFocus() {
        if (this.editor) {
            this.editor.layout();
        }
    }

    editorDidMount(editor) {
        this.editorLayoutAndFocus();

        if (this.props.fontSize && this.props.breakpoints && Array.isArray(this.props.breakpoints) && this.props.breakpoints.length > 0) {     
            this.props.breakpoints.map((item) => {
                helpers.addBreakpointMarker(this.editor, item, this.props.fontSize, this.props.disabledBreakpoints, this.props.resolvedBreakpoints);
            });
        }
        helpers.markParams(editor, this.__current_value);
        helpers.markTransactions(editor, this.__current_value);
        // monaco.editor.tokenize() (used by markTransactions to tell code from comments/strings)
        // reads TokenizationRegistry.get(languageId) synchronously and falls back to a no-op
        // "null" tokenizer if nothing is registered yet — it does kick off
        // TokenizationRegistry.getOrCreate(languageId) to resolve the real, async-registered
        // factory-based tokenizer, but doesn't await it, so the very first tokenize() call after
        // mount can silently use the fallback (mis-highlighting comment text) until something
        // else (e.g. an edit) calls tokenize() again after the factory has resolved. Explicitly
        // awaiting the real registry here and re-running the markers once it resolves removes
        // that race instead of relying on the user's first edit to paper over it.
        TokenizationRegistry.getOrCreate('javascript').then(() => {
            helpers.markParams(editor, this.__current_value);
            helpers.markTransactions(editor, this.__current_value);
        });

        this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KEY_L, () => {
            this.props.handleMainMenuEvent('MENU_CMD_VIEW_EVENT_LOG');
        });
        this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KEY_I, () => {
            // do nothing, to avoid double execution
        });
    }

    trigger(trigger) {
        // make sure we react to the external trigger only with the editor has a focus (e.g. cursor is blinking inside the editor)
        if (this.editor && trigger && this.editor.hasTextFocus()) {
            if (trigger === 'undo') {
                this.editor.getModel().undo();
            }
            else if (trigger === 'redo') {
                this.editor.getModel().redo();
            }
            else if (trigger === 'find') {
                this.editor.getAction(EDITOR_ACTION_FIND).run();
            }
            else if (trigger === 'replace') {
                this.editor.getAction(EDITOR_ACTION_REPLACE).run();
            }
        }
    }

    /**
     * Selects the range and scrolls the editor to it. Returns false if the editor is not ready yet.
     */
    revealRange(line, column, length) {
        if (!this.editor || !this.editor.getModel()) {
            return false;
        }
        const model = this.editor.getModel();
        if (!Number.isInteger(line) || line < 1 || line > model.getLineCount()) {
            return true;
        }
        const startColumn = Math.max(1, column || 1);
        const range = new monaco.Range(line, startColumn, line, startColumn + Math.max(0, length || 0));
        this.editor.setSelection(range);
        this.editor.revealRangeInCenterIfOutsideViewport(range);
        this.editor.focus();
        return true;
    }

    async liftOff() {
        try {
            const { featureLanguageLoaded, setFatureLanguageLoaded } = this.props;
            if (!featureLanguageLoaded) {
                // see https://www.npmjs.com/package/onigasm#light-it-up
                await loadWASM(process.env.NODE_ENV === 'development' ?
                    path.join(__dirname, '../../node_modules/onigasm/lib/onigasm.wasm') :
                    require('onigasm/lib/onigasm.wasm'));
            
                const registry = new Registry({
                    getGrammarDefinition: async (scopeName) => {
                        return {
                            format: 'plist',
                            content: await (await fetch('./components/MonacoEditor/cucumber/feature.tmLanguage')).text()
                        };
                    }
                });
            
                // map of monaco "language id's" to TextMate scopeNames
                const grammars = new Map();
                grammars.set('feature', 'feature.feature');
            
                await wireTmGrammars(monaco, registry, grammars);
                setFatureLanguageLoaded();
            }
        } catch (e) {
            console.log('liftOff error', e);
        }
    }

    async initMonaco() {
        const value = this.props.value !== null ? this.props.value : this.props.defaultValue;
        const { language, theme, fontSize, featureLanguageLoaded } = this.props;

        let saveFontSize = DEFAULT_FONT_SIZE;

        if (
            fontSize &&
            parseInt(fontSize) &&
            fontSize >= FONT_SIZE_MIN && 
            fontSize <= FONT_SIZE_MAX
        ) {
            saveFontSize = fontSize;
        }

        if (this.editorContainer) {
            // Before initializing monaco editor
            this.editorWillMount();
            
            if (language && typeof language === 'string' && language === 'feature' && !featureLanguageLoaded) {
                monaco.languages.register({ 
                    id: 'feature',
                    aliases: [
                        'Gherkin',
                        'feature'
                    ],
                    extensions: [
                        '.feature'
                    ]
                });
    
                await this.liftOff();
    
                monaco.languages.onLanguage('feature', () => {    
                    monaco.languages.setLanguageConfiguration('feature', {
                        comments: {
                            lineComment: '#'
                        }
                    });
                });
            }

            monaco.editor.defineTheme('oxygen-theme', {
                base: 'vs', // can also be vs-dark or hc-black
                inherit: true,
                rules: [],
                colors: {}
            });

            monaco.editor.defineTheme('oxygen-theme-dark', {
                base: 'vs-dark',
                inherit: true,
                rules: [],
                colors: {}
            });

            this.editor = monaco.editor.create(this.editorContainer, {
                value,
                language,
                ...MONACO_DEFAULT_OPTIONS,
                fontSize: saveFontSize,
                lineHeight: saveFontSize*RATIO,
                renderWhitespace: 'none'
            });
            oxygenIntellisense(monaco);
            if (theme) {
                monaco.editor.setTheme(theme);
            }
            this.hookToEditorEvents();
            // After initializing monaco editor
            this.editorDidMount(this.editor);
        }
    }

    destroyMonaco() {
        if (typeof this.editor !== 'undefined') {
            this.editor.dispose();
        }
    }

    onBreakpointsUpdate = (bps) => {
        const {
            filePath,
            fileName
        } = this.props;

        this.props.onBreakpointsUpdate(filePath, bps, fileName);
    };

    onValueChange = (content) => {
        const {
            filePath,
            fileName
        } = this.props;

        this.props.onValueChange(filePath, content, fileName);
    };

    onSelectionChange = (bps) => {
        const {
            filePath
        } = this.props;

        this.props.onSelectionChange(filePath, bps);
    };

    /**
     * Watching click events
     */
    hookToEditorEvents = () => {
        const { language } = this.props;
        const editor = this.editor;

        editor.onDidChangeModelContent(onDidChangeModelContent.bind(this));
        editor.onDidChangeCursorSelection(onDidChangeCursorSelection.bind(this));

        editor.onMouseDown((e) => {
            const { target: { element, position } } = e;

            if (
                element.className &&
                element.className.includes &&
                element.className.includes('line-numbers') &&
                language !== 'feature'
            ) {
                // a gutter click's native mousedown isn't prevented by default, so any tiny
                // mouse movement between mousedown and mouseup (easy to trigger unintentionally)
                // starts a normal text-selection drag in the editor. Prevent that up front.
                e.event.preventDefault();
                e.event.stopPropagation();

                const ln = position.lineNumber;

                editor.setSelection(new monaco.Selection(ln, 1, ln, 1));
                editor.focus();

                const marker = helpers.getBreakpointMarker(editor, ln);
                const { waitUpdateBreakpoints } = this.props;

                if (waitUpdateBreakpoints) {
                    //ignored
                    console.warn('Breakpoint cannot be added before previous breackpoint adding finished');
                } else {
                    // if user clicks on line-number panel, handle it as adding or removing a breakpoint at this line
                    if (editor.getModel().getLineContent(ln).trim().length > 0) {
                        if (!marker) {
                            if (helpers.addBreakpointMarker(editor, ln, this.props.fontSize, this.props.disabledBreakpoints, this.props.resolvedBreakpoints)) {
                                this.onBreakpointsUpdate(helpers.breakpointMarkersToLineNumbers(editor));
                            }
                        }
                        else {
                            if (helpers.removeBreakpointMarker(editor, ln)) {
                                this.onBreakpointsUpdate(helpers.breakpointMarkersToLineNumbers(editor));
                            }
                        }
                    } else {
                        if (!marker) {
                            console.warn('Breakpoint cannot be added at the empty line.');
                        } else {
                            if (helpers.removeBreakpointMarker(editor, ln)) {
                                this.onBreakpointsUpdate(helpers.breakpointMarkersToLineNumbers(editor));
                            }
                        }
                    }
                }
            }
        });
    };

    assignRef = (component) => {
        this.editorContainer = component;
    };

    render() {
        const { width, height, visible } = this.props;
        const { editorClasses } = this.state;
        const fixedWidth = width.toString().indexOf('%') !== -1 ? width : `${width}px`;
        const fixedHeight = height.toString().indexOf('%') !== -1 ? height : `${height}px`;
        const style = {
            width: fixedWidth,
            height: fixedHeight,
            display: visible ? 'block' : 'none',
        };
        const classNames = [
            EDITOR_CONTAINER_CLASS_NAME,
            ...editorClasses,
        ].join(' ');
        return <div ref={this.assignRef} style={style} className={ classNames } />;
    }
}

MonacoEditor.defaultProps = {
    visible: true,
    editorReadOnly: false,
    fontSize: 12,
    width: '100%',
    height: '100%',
    value: null,
    defaultValue: '',
    language: 'javascript',
    theme: 'oxygen-theme',
    options: {},
    editorDidMount: noop,
    editorWillMount: noop,
    onValueChange: noop,
    onSelectionChange: noop,
    onBreakpointsUpdate: noop,
};
