import crypto from 'node:crypto';

function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plistVal(val: unknown, indent = ''): string {
  if (val === null || val === undefined) return `${indent}<string></string>`;
  if (typeof val === 'boolean') return `${indent}<${val ? 'true' : 'false'}/>`;
  if (typeof val === 'number') {
    return Number.isInteger(val) ? `${indent}<integer>${val}</integer>` : `${indent}<real>${val}</real>`;
  }
  if (typeof val === 'string') {
    return `${indent}<string>${xmlEsc(val)}</string>`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return `${indent}<array/>`;
    return `${indent}<array>\n${val.map((item) => plistVal(item, indent + '  ')).join('\n')}\n${indent}</array>`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return `${indent}<dict/>`;
    const inner = entries
      .map(([k, v]) => `${indent}  <key>${xmlEsc(k)}</key>\n${plistVal(v, indent + '  ')}`)
      .join('\n');
    return `${indent}<dict>\n${inner}\n${indent}</dict>`;
  }
  return `${indent}<string>${xmlEsc(String(val))}</string>`;
}

function actionOutputRef(uuid: string, outputName: string, aggrandizements?: Array<Record<string, unknown>>) {
  return {
    Value: {
      OutputName: outputName,
      OutputUUID: uuid,
      Type: 'ActionOutput',
      ...(aggrandizements ? { Aggrandizements: aggrandizements } : {}),
    },
    WFSerializationType: 'WFTextTokenAttachment',
  };
}

function tokenStringWithOutput(uuid: string, outputName: string) {
  return {
    Value: {
      attachmentsByRange: {
        '{0, 1}': {
          OutputName: outputName,
          OutputUUID: uuid,
          Type: 'ActionOutput',
        },
      },
      string: '\uFFFC',
    },
    WFSerializationType: 'WFTextTokenString',
  };
}

function dictTextItem(key: string, value: string | Record<string, unknown>) {
  return {
    WFItemType: 0,
    WFKey: {
      Value: { string: key },
      WFSerializationType: 'WFTextTokenString',
    },
    WFValue:
      typeof value === 'string'
        ? {
            Value: { string: value },
            WFSerializationType: 'WFTextTokenString',
          }
        : value,
  };
}

export function buildJisrShortcutPlist(params: {
  endpointUrl: string;
  shortcutKey: string;
  sessionId?: string;
}): string {
  const uRepeat = crypto.randomUUID().toUpperCase();
  const uDictate = crypto.randomUUID().toUpperCase();
  const uHttp = crypto.randomUUID().toUpperCase();
  const uSpoken = crypto.randomUUID().toUpperCase();
  const uAction = crypto.randomUUID().toUpperCase();
  const uIfCall = crypto.randomUUID().toUpperCase();
  const uPhone = crypto.randomUUID().toUpperCase();
  const uIfPhone = crypto.randomUUID().toUpperCase();
  const uContactQ = crypto.randomUUID().toUpperCase();
  const uFoundContact = crypto.randomUUID().toUpperCase();
  const uEndText = crypto.randomUUID().toUpperCase();
  const uIfEnd = crypto.randomUUID().toUpperCase();

  const actions: Array<Record<string, unknown>> = [
    // 1. Greet user aloud
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.speaktext',
      WFWorkflowActionParameters: {
        WFSpeakTextLanguage: 'ar-SA',
        WFSpeakTextText: 'أهلاً، أنا جسر، آمرني؟',
        WFSpeakTextWait: true,
      },
    },

    // 2. Start Repeat 15 Times (continuous conversation loop)
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.count',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uRepeat,
        WFControlFlowMode: 0,
        WFRepeatCount: 15,
      },
    },

    // 3. Dictate Arabic speech
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.dictatetext',
      WFWorkflowActionParameters: {
        UUID: uDictate,
        WFDictateTextStopListening: 'After Short Pause',
        WFSpeechLanguage: 'ar-SA',
      },
    },

    // 4. Send dictated text to Jisr server
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
      WFWorkflowActionParameters: {
        ShowHeaders: true,
        UUID: uHttp,
        WFHTTPBodyType: 'JSON',
        WFHTTPHeaders: {
          Value: {
            WFDictionaryFieldValueItems: [
              dictTextItem('X-Jisr-Shortcut-Key', params.shortcutKey),
              dictTextItem('Content-Type', 'application/json'),
            ],
          },
          WFSerializationType: 'WFDictionaryFieldValue',
        },
        WFHTTPMethod: 'POST',
        WFJSONValues: {
          Value: {
            WFDictionaryFieldValueItems: [
              dictTextItem('text', tokenStringWithOutput(uDictate, 'النص المملى')),
              dictTextItem('sessionId', params.sessionId || 'siri-main'),
            ],
          },
          WFSerializationType: 'WFDictionaryFieldValue',
        },
        WFURL: params.endpointUrl,
      },
    },

    // 5. Extract spokenText and speak it aloud
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: uSpoken,
        WFDictionaryKey: 'spokenText',
        WFInput: actionOutputRef(uHttp, 'محتويات URL'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.speaktext',
      WFWorkflowActionParameters: {
        WFSpeakTextLanguage: 'ar-SA',
        WFSpeakTextText: tokenStringWithOutput(uSpoken, 'قيمة القاموس'),
        WFSpeakTextWait: true,
      },
    },

    // 6. Check if iphoneAction == call_contact
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: uAction,
        WFDictionaryKey: 'iphoneAction',
        WFInput: actionOutputRef(uHttp, 'محتويات URL'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfCall,
        WFCondition: 4, // is
        WFConditionalActionString: 'call_contact',
        WFControlFlowMode: 0,
        WFInput: {
          Type: 'Variable',
          Variable: actionOutputRef(uAction, 'قيمة القاموس', [
            {
              CoercionItemClass: 'WFStringContentItem',
              Type: 'WFCoercionVariableAggrandizement',
            },
          ]),
        },
      },
    },

    // 6a. Extract phoneNumber
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: uPhone,
        WFDictionaryKey: 'phoneNumber',
        WFInput: actionOutputRef(uHttp, 'محتويات URL'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfPhone,
        WFCondition: 100, // has any value
        WFControlFlowMode: 0,
        WFInput: {
          Type: 'Variable',
          Variable: actionOutputRef(uPhone, 'قيمة القاموس', [
            {
              CoercionItemClass: 'WFStringContentItem',
              Type: 'WFCoercionVariableAggrandizement',
            },
          ]),
        },
      },
    },
    // Call direct phoneNumber
    {
      WFWorkflowActionIdentifier: 'com.apple.mobilephone.call',
      WFWorkflowActionParameters: {
        WFCallContact: actionOutputRef(uPhone, 'قيمة القاموس'),
      },
    },
    // Otherwise search iPhone Contacts by contactQuery
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfPhone,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: uContactQ,
        WFDictionaryKey: 'contactQuery',
        WFInput: actionOutputRef(uHttp, 'محتويات URL'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.filter.contacts',
      WFWorkflowActionParameters: {
        UUID: uFoundContact,
        WFContentItemFilter: {
          Value: {
            WFActionParameterFilterPrefix: 1,
            WFActionParameterFilterTemplates: [
              {
                Operator: 99, // contains
                Property: 'Name',
                Removable: true,
                Values: {
                  String: tokenStringWithOutput(uContactQ, 'قيمة القاموس'),
                },
              },
            ],
          },
          WFSerializationType: 'WFContentPredicateTableTemplate',
        },
        WFContentItemLimitEnabled: true,
        WFContentItemLimitNumber: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: 'com.apple.mobilephone.call',
      WFWorkflowActionParameters: {
        WFCallContact: actionOutputRef(uFoundContact, 'جهات الاتصال'),
      },
    },
    // End If phoneNumber
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfPhone,
        WFControlFlowMode: 2,
      },
    },
    // Stop Shortcut after placing call
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.exit',
      WFWorkflowActionParameters: {},
    },
    // End If call_contact
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfCall,
        WFControlFlowMode: 2,
      },
    },

    // 7. Check if endCallText == "yes" -> Stop This Shortcut
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
      WFWorkflowActionParameters: {
        UUID: uEndText,
        WFDictionaryKey: 'endCallText',
        WFInput: actionOutputRef(uHttp, 'محتويات URL'),
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfEnd,
        WFCondition: 4, // is
        WFConditionalActionString: 'yes',
        WFControlFlowMode: 0,
        WFInput: {
          Type: 'Variable',
          Variable: actionOutputRef(uEndText, 'قيمة القاموس', [
            {
              CoercionItemClass: 'WFStringContentItem',
              Type: 'WFCoercionVariableAggrandizement',
            },
          ]),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.exit',
      WFWorkflowActionParameters: {},
    },
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uIfEnd,
        WFControlFlowMode: 2,
      },
    },

    // 8. End Repeat
    {
      WFWorkflowActionIdentifier: 'is.workflow.actions.repeat.count',
      WFWorkflowActionParameters: {
        GroupingIdentifier: uRepeat,
        WFControlFlowMode: 2,
      },
    },
  ];

  const root = {
    WFWorkflowActions: actions,
    WFWorkflowClientVersion: '2700.0.4',
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: false,
    WFWorkflowIcon: {
      WFWorkflowIconGlyphNumber: 59836,
      WFWorkflowIconStartColor: 4282601983,
    },
    WFWorkflowImportQuestions: [],
    WFWorkflowInputContentItemClasses: ['WFStringContentItem'],
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: '900',
    WFWorkflowNoInputBehavior: {
      Name: 'WFWorkflowNoInputBehaviorAskForInput',
      Parameters: {},
    },
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowTypes: ['NCWidget', 'WatchKit'],
  };

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    plistVal(root),
    '</plist>',
    '',
  ].join('\n');
}
